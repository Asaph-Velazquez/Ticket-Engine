#!/usr/bin/env python3
"""Mide los tiempos del Módulo 2 contra el servicio real (RNF-36).

- Latencia de POST /api/asientos/bloquear (secuencial y con 50 compradores simultáneos).
- Propagación: desde que un comprador envía el bloqueo hasta que otro navegador conectado por
  WebSocket recibe la actualización firmada.

Uso: python3 scripts/medir_m2.py [--catalog http://127.0.0.1:8002] [--identity http://127.0.0.1:8001]
Crea un evento de prueba propio (y lo cancela al final) para no tocar el evento demo.
"""
import argparse
import asyncio
import json
import os
import statistics
import time
import uuid

import httpx
import websockets


def env():
    e = {}
    p = os.path.join(os.path.dirname(__file__), "..", ".env.dev")
    for line in open(p):
        if "=" in line and not line.startswith("#"):
            k, v = line.rstrip("\n").split("=", 1)
            e[k] = v
    return e


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(round(q / 100 * (len(xs) - 1))))]


def resumen(nombre, xs):
    return {"medicion": nombre, "n": len(xs), "p50_ms": round(statistics.median(xs), 1),
            "p95_ms": round(pct(xs, 95), 1), "max_ms": round(max(xs), 1)}


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--catalog", default="http://127.0.0.1:8002")
    ap.add_argument("--identity", default="http://127.0.0.1:8001")
    a = ap.parse_args()
    E = env()
    async with httpx.AsyncClient(timeout=20) as c:
        adm = (await c.post(f"{a.identity}/api/auth/login", json={"email": E["ADMIN_EMAIL"], "password": E["ADMIN_PASSWORD"]})).json()["access_token"]
        H = {"Authorization": f"Bearer {adm}"}
        filas = [chr(ord("A") + i) for i in range(12)]
        ev = (await c.post(f"{a.catalog}/api/eventos", headers=H, json={
            "nombre": "Prueba de rendimiento", "descripcion": "Evento temporal para medir RNF-36",
            "fecha": time.strftime("%Y-%m-%d", time.localtime(time.time() + 30 * 86400)),
            "hora_inicio": "18:00", "hora_fin": "20:00",
            "zonas": [{"nombre": "General", "precio_centavos": 10000, "color": "#2F6FEB", "filas": filas, "asientos_por_fila": 25}]})).json()
        eid = ev["evento"]["id"] if "evento" in ev else ev["id"]
        await c.post(f"{a.catalog}/api/eventos/{eid}/publicar", headers=H)
        asientos = [x["id"] for x in (await c.get(f"{a.catalog}/api/eventos/{eid}")).json()["asientos"]]

        async def comprador():
            em = f"carga-{uuid.uuid4().hex[:10]}@escom.mx"
            await c.post(f"{a.identity}/api/auth/register", json={"email": em, "password": "Carga-Segura-2026", "nombre": "Carga"})
            r = await c.post(f"{a.identity}/api/auth/login", json={"email": em, "password": "Carga-Segura-2026"})
            return r.json()["access_token"]

        tokens = await asyncio.gather(*[comprador() for _ in range(60)])
        libres = list(asientos)

        async def bloquear(tok, aid):
            t0 = time.perf_counter()
            r = await c.post(f"{a.catalog}/api/asientos/bloquear", headers={"Authorization": f"Bearer {tok}"},
                             json={"evento_id": eid, "asiento_ids": [aid]})
            dt = (time.perf_counter() - t0) * 1000
            assert r.status_code == 200, r.text
            return dt, r.json()["lock_token"]

        async def liberar(tok, lt):
            await c.post(f"{a.catalog}/api/asientos/liberar", headers={"Authorization": f"Bearer {tok}"}, json={"lock_token": lt})

        # 1) Secuencial: 120 bloqueos (2 por comprador, liberando cada uno)
        sec = []
        for i in range(120):
            tok = tokens[i % 60]
            dt, lt = await bloquear(tok, libres[i % len(libres)])
            sec.append(dt)
            await liberar(tok, lt)

        # 2) Concurrente: 50 compradores a la vez, cada uno un asiento distinto
        conc = await asyncio.gather(*[bloquear(tokens[i], libres[100 + i]) for i in range(50)])
        conc_ms = [d for d, _ in conc]
        await asyncio.gather(*[liberar(tokens[i], conc[i][1]) for i in range(50)])

        # 3) Propagación por WebSocket
        ws_url = a.catalog.replace("http", "ws") + f"/ws/eventos/{eid}"
        prop = []
        async with websockets.connect(ws_url) as ws:
            await ws.recv()  # hello
            await ws.recv()  # snapshot
            for i in range(40):
                aid = libres[200 + i]
                t0 = time.perf_counter()
                send = asyncio.create_task(c.post(f"{a.catalog}/api/asientos/bloquear",
                                                  headers={"Authorization": f"Bearer {tokens[i]}"},
                                                  json={"evento_id": eid, "asiento_ids": [aid]}))
                while True:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if m.get("type") == "seat_update" and m["payload"].get("asiento_id") == aid and m["payload"].get("estado") == "BLOQUEADO":
                        prop.append((time.perf_counter() - t0) * 1000)
                        break
                r = await send
                await liberar(tokens[i], r.json()["lock_token"])
                # descarta la actualización de la liberación
                try:
                    while True:
                        m = json.loads(await asyncio.wait_for(ws.recv(), 0.3))
                        if m.get("type") == "seat_update" and m["payload"].get("asiento_id") == aid:
                            break
                except asyncio.TimeoutError:
                    pass

        await c.post(f"{a.catalog}/api/eventos/{eid}/cancelar", headers=H)
        out = [resumen("Bloqueo secuencial (1 asiento)", sec), resumen("Bloqueo con 50 compradores simultáneos", conc_ms),
               resumen("Propagación al mapa de otro navegador (WebSocket)", prop)]
        print(json.dumps(out, ensure_ascii=False, indent=2))


asyncio.run(main())
