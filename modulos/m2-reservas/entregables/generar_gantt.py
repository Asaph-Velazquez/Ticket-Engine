"""Genera el plan del Módulo 2 para GanttProject (.gan) y como CSV (actividad, inicio, fin, responsable)."""
import csv
from datetime import date, timedelta
from pathlib import Path
from xml.sax.saxutils import quoteattr

ROLES = ["Tech Lead & Arquitecto de Software", "Cripto & Security Engineer", "Backend Developer A",
         "Backend Developer B", "Frontend / UI Developer", "QA, DevOps & Integration Engineer"]
TL, CR, BA, BB, FE, QA = range(6)

# (fase, actividad, inicio, fin, responsables, % avance)
PLAN = [
    ("Análisis y diseño", None, None, None, None, None),
    (None, "Arquitectura del módulo y contratos con M3, M4 y M6", "2026-10-27", "2026-11-03", [TL], 100),
    (None, "Modelo de amenazas y política criptográfica del módulo", "2026-10-28", "2026-11-03", [CR], 100),
    (None, "Modelo de datos EVENTO, ZONA y ASIENTO", "2026-10-29", "2026-11-03", [BA], 100),
    (None, "Diseño del mapa interactivo del auditorio", "2026-10-29", "2026-11-03", [FE], 100),
    ("Implementación", None, None, None, None, None),
    (None, "Administración de eventos y cartelera (RF-41, RF-42)", "2026-11-04", "2026-11-11", [BA], 100),
    (None, "Bloqueo atómico de asientos en Redis (RF-44)", "2026-11-09", "2026-11-16", [BA, CR], 100),
    (None, "lock_token HMAC y verificación para M3 y M4 (RF-45)", "2026-11-12", "2026-11-18", [CR, BB], 100),
    (None, "Mapa firmado y WebSocket en tiempo real (RF-46, RF-47)", "2026-11-16", "2026-11-23", [BB, CR], 100),
    (None, "Liberación automática y sincronización con pagos (RF-48)", "2026-11-18", "2026-11-24", [BB], 100),
    (None, "Mapa interactivo en la interfaz (RF-43)", "2026-11-09", "2026-11-24", [FE], 100),
    (None, "Pruebas unitarias y de concurrencia", "2026-11-11", "2026-11-25", [QA], 100),
    (None, "Pipeline de CI y contenedores", "2026-11-18", "2026-11-25", [QA], 100),
    ("Integración y despliegue", None, None, None, None, None),
    (None, "Acordar contrato de API con los Tech Leads de M3, M4 y M6", "2026-11-25", "2026-11-27", [TL], 0),
    (None, "Integración con los módulos de los otros equipos", "2026-11-30", "2026-12-04", [BB, TL], 0),
    (None, "Despliegue en Azure y prueba de destrucción y recreación", "2026-11-30", "2026-12-02", [QA], 0),
    (None, "Prueba con Stripe Sandbox real (llaves de prueba)", "2026-12-01", "2026-12-02", [BB], 0),
    (None, "Pruebas de punta a punta y de carga", "2026-12-02", "2026-12-04", [QA], 0),
    ("Documentación y cierre", None, None, None, None, None),
    (None, "RNF y casos de uso en el documento del proyecto (amarillo)", "2026-11-25", "2026-11-27", [TL, CR], 50),
    (None, "Diagramas de arquitectura y de base de datos", "2026-11-25", "2026-11-27", [TL, BA], 50),
    (None, "Preparar presentación y ensayo", "2026-12-02", "2026-12-04", [FE, TL], 0),
    (None, "Revisión del módulo", "2026-12-07", "2026-12-07", list(range(6)), 0),
    (None, "Presentación ante jurado", "2026-12-08", "2026-12-08", list(range(6)), 0),
]


def d(s):
    return date.fromisoformat(s)


def dias_habiles(a: date, b: date) -> int:
    n, x = 0, a
    while x <= b:
        if x.weekday() < 5:
            n += 1
        x += timedelta(days=1)
    return max(n, 1)


tasks, allocs, rows = [], [], []
tid = 0
fase_abierta = False
for fase, act, ini, fin, resp, avance in PLAN:
    if fase:
        if fase_abierta:
            tasks.append("    </task>")
        tasks.append(f'    <task id="{tid}" name={quoteattr(fase)} color="#74203f" meeting="false" '
                     f'start="2026-10-27" duration="1" complete="0" expand="true">')
        tid += 1
        fase_abierta = True
        continue
    hito = ini == fin and act.startswith(("Revisión", "Presentación ante"))
    dur = 0 if hito else dias_habiles(d(ini), d(fin))
    tasks.append(f'      <task id="{tid}" name={quoteattr(act)} color="#b98a2e" meeting="{str(hito).lower()}" '
                 f'start="{ini}" duration="{dur}" complete="{avance}" expand="true"/>')
    for i, r in enumerate(resp):
        allocs.append(f'    <allocation task-id="{tid}" resource-id="{r}" function="Default:0" '
                      f'responsible="{str(i == 0).lower()}" load="100.0"/>')
    rows.append([act, ini, fin, ", ".join(ROLES[r] for r in resp), f"{avance}%"])
    tid += 1
tasks.append("    </task>")

resources = "\n".join(f'    <resource id="{i}" name={quoteattr(r)} function="Default:0" contacts="" phone=""/>'
                      for i, r in enumerate(ROLES))
gan = f'''<?xml version="1.0" encoding="UTF-8"?>
<project name="Módulo 2: Cartelera, asientos y bloqueo" company="ESCOM-IPN, Criptografía 2" webLink="" view-date="2026-10-26" view-index="0" gantt-divider-location="420" resource-divider-location="300" version="3.2.3240" locale="es_MX">
  <description><![CDATA[Plan de trabajo del Módulo 2 del Sistema Seguro de Emisión y Validación de Boletos Digitales.]]></description>
  <view zooming-state="default:3" id="gantt-chart"/>
  <view id="resource-table"/>
  <tasks empty-milestones="true">
    <taskproperties>
      <taskproperty id="tpd0" name="type" type="default" valuetype="icon"/>
      <taskproperty id="tpd1" name="priority" type="default" valuetype="icon"/>
      <taskproperty id="tpd2" name="info" type="default" valuetype="icon"/>
      <taskproperty id="tpd3" name="name" type="default" valuetype="text"/>
      <taskproperty id="tpd4" name="begindate" type="default" valuetype="date"/>
      <taskproperty id="tpd5" name="enddate" type="default" valuetype="date"/>
      <taskproperty id="tpd6" name="duration" type="default" valuetype="int"/>
      <taskproperty id="tpd7" name="completion" type="default" valuetype="int"/>
      <taskproperty id="tpd8" name="coordinator" type="default" valuetype="text"/>
      <taskproperty id="tpd9" name="predecessorsr" type="default" valuetype="text"/>
    </taskproperties>
{chr(10).join(tasks)}
  </tasks>
  <resources>
{resources}
  </resources>
  <allocations>
{chr(10).join(allocs)}
  </allocations>
  <vacations/>
  <previous/>
  <roles roleset-name="Default"/>
</project>
'''
out = Path(__file__).parent / "modulo-2"
out.mkdir(exist_ok=True)
(out / "Gantt-Modulo-2.gan").write_text(gan, encoding="utf-8")
with open(out / "Gantt-Modulo-2.csv", "w", newline="", encoding="utf-8-sig") as f:
    w = csv.writer(f)
    w.writerow(["Actividad", "Inicio", "Fin", "Responsable(s)", "Avance"])
    w.writerows(rows)
print("ok", len(rows), "actividades")
