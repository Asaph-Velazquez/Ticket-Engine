/**
 * RF-46 / RF-47: suscripción al mapa en vivo con verificación HMAC de cada mensaje.
 *
 * Los mensajes se procesan EN ORDEN (cola de promesas) porque la verificación es asíncrona: si se
 * verificaran en paralelo, un `seat_update` podría aplicarse antes que el `snapshot` que lo precede.
 * Cada reconexión crea un verificador nuevo, porque el servidor entrega una `map_key` distinta por
 * conexión.
 */
import { useEffect, useRef, useState } from 'react';
import { mapaWsUrl } from '../api/catalog.js';
import { MapFeedVerifier } from '../crypto/hmac.js';

export function useSeatFeed(eventoId, { onSnapshot, onUpdate, enabled = true }) {
  const [status, setStatus] = useState('connecting'); // connecting | live | reconnecting | unavailable
  const [stats, setStats] = useState({ verified: 0, rejected: 0, lastReason: null, lastAt: null });
  const handlers = useRef({ onSnapshot, onUpdate });
  handlers.current = { onSnapshot, onUpdate };

  useEffect(() => {
    if (!eventoId || !enabled || typeof WebSocket === 'undefined') return undefined;
    let ws;
    let closed = false;
    let attempts = 0;
    let timer;
    let totals = { verified: 0, rejected: 0 };

    const connect = () => {
      const verifier = new MapFeedVerifier(eventoId);
      let queue = Promise.resolve();
      let gotHello = false;
      try {
        ws = new WebSocket(mapaWsUrl(eventoId));
      } catch {
        scheduleReconnect();
        return;
      }
      ws.onmessage = (ev) => {
        queue = queue.then(async () => {
          const r = await verifier.handle(ev.data);
          if (closed) return;
          if (r.ok && r.type === 'hello') {
            gotHello = true;
            attempts = 0;
            setStatus('live');
            return;
          }
          if (r.ignored) return;
          if (!r.ok) {
            totals = { ...totals, rejected: totals.rejected + 1 };
            setStats({ ...totals, lastReason: r.reason, lastAt: Date.now() });
            // eslint-disable-next-line no-console
            console.warn('[mapa] mensaje rechazado:', r.reason);
            return;
          }
          totals = { ...totals, verified: totals.verified + 1 };
          setStats((s) => ({ ...s, ...totals, lastAt: Date.now() }));
          if (r.type === 'snapshot') handlers.current.onSnapshot?.(r.payload);
          else handlers.current.onUpdate?.(r.payload);
        });
      };
      ws.onclose = () => {
        if (closed) return;
        setStatus(gotHello ? 'reconnecting' : attempts > 2 ? 'unavailable' : 'reconnecting');
        scheduleReconnect();
      };
      ws.onerror = () => {
        /* onclose se encarga */
      };
    };

    const scheduleReconnect = () => {
      if (closed) return;
      attempts += 1;
      const delay = Math.min(15000, 800 * 2 ** Math.min(attempts, 5)) + Math.random() * 400;
      timer = setTimeout(connect, delay);
    };

    setStatus('connecting');
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      if (ws && ws.readyState <= 1) ws.close(1000, 'salida');
    };
  }, [eventoId, enabled]);

  return { status, stats };
}
