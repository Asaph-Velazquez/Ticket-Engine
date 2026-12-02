/**
 * RF-40 Aforo en vivo (SSE cada 2 s) · RF-39 integridad de la bitácora de accesos encadenada
 * (entry_hash = sha256(prev_hash ‖ entrada), mac = HMAC(LEDGER_KEY, entry_hash)).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { aforoStreamUrl, getAforo, getBitacora, verificarBitacora } from '../../api/access.js';
import { listEventos } from '../../api/catalog.js';
import { asList, errorMessage } from '../../api/client.js';
import { ellipsize } from '../../crypto/encoding.js';
import { Icon } from '../../components/Icons.jsx';
import { Button, Estado, StateBlock } from '../../components/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { formatShortDate, formatTime } from '../../lib/format.js';

const EVENT_KEY = 'boletos.aforo.evento';

/** Barra de capacidad: dentro (verde) sobre vendidos (gris claro) sobre el total. */
function CapacityBar({ capacidad, vendidos, ingresados }) {
  const pv = capacidad ? Math.min(100, (vendidos / capacidad) * 100) : 0;
  const pi = capacidad ? Math.min(100, (ingresados / capacidad) * 100) : 0;
  return (
    <div className="capacity" role="img" aria-label={`Dentro ${ingresados} de ${capacidad} lugares; vendidos ${vendidos}`}>
      <span className="capacity__sold" style={{ width: `${pv}%` }} />
      <span className="capacity__in" style={{ width: `${pi}%` }} />
    </div>
  );
}

/** Las entradas de la bitácora pueden venir planas o con la `entrada` anidada: se normalizan. */
function ledgerRow(e) {
  const inner = e.entrada && typeof e.entrada === 'object' ? e.entrada : {};
  const pick = (...keys) => {
    for (const k of keys) {
      if (e[k] != null) return e[k];
      if (inner[k] != null) return inner[k];
    }
    return null;
  };
  return {
    id: pick('id', 'seq', 'secuencia', 'entry_hash'),
    ts: pick('ts', 'creado_en', 'fecha', 'timestamp', 'created_at'),
    veredicto: pick('veredicto', 'resultado'),
    motivo: pick('motivo'),
    ticket: pick('ticket_id'),
    device: pick('device_id', 'dispositivo_id', 'dispositivo'),
    hash: pick('entry_hash', 'hash'),
    prev: pick('prev_hash'),
  };
}

const VTONE = { Válido: 'ok', Replay: 'warn', Falso: 'bad', 'Ya ingresó': 'bad' };

export default function Aforo() {
  const eventos = useAsync(() => listEventos(), []);
  const list = asList(eventos.data, 'eventos');
  const [eventoId, setEventoId] = useState(() => {
    try {
      return localStorage.getItem(EVENT_KEY) || '';
    } catch {
      return '';
    }
  });
  const [aforo, setAforo] = useState(null);
  const [live, setLive] = useState('idle'); // idle | live | polling | error
  const [aforoError, setAforoError] = useState(null);
  const lastRef = useRef(null);

  useEffect(() => {
    if (!eventoId && list.length) setEventoId(String(list[0].id));
  }, [list, eventoId]);

  // SSE con respaldo por sondeo
  useEffect(() => {
    if (!eventoId) return undefined;
    try {
      localStorage.setItem(EVENT_KEY, eventoId);
    } catch {
      /* nada */
    }
    let es;
    let poll;
    let closed = false;
    setAforo(null);
    setAforoError(null);
    const apply = (d) => {
      if (closed || !d) return;
      setAforo(d);
      setAforoError(null);
      lastRef.current = Date.now();
    };
    const startPolling = () => {
      if (poll) return;
      setLive('polling');
      const tick = () =>
        getAforo(eventoId)
          .then(apply)
          .catch((e) => !closed && setAforoError(e));
      tick();
      poll = setInterval(tick, 3000);
    };
    getAforo(eventoId).then(apply).catch((e) => !closed && setAforoError(e));
    if (typeof EventSource !== 'undefined') {
      es = new EventSource(aforoStreamUrl(eventoId));
      es.onopen = () => !closed && setLive('live');
      es.onmessage = (ev) => {
        try {
          apply(JSON.parse(ev.data));
          setLive('live');
        } catch {
          /* línea no JSON (keep-alive) */
        }
      };
      es.onerror = () => {
        if (closed) return;
        // EventSource reintenta solo; si no hay datos recientes se activa el sondeo.
        if (!lastRef.current || Date.now() - lastRef.current > 6000) {
          es.close();
          startPolling();
        }
      };
    } else startPolling();
    return () => {
      closed = true;
      es?.close();
      clearInterval(poll);
    };
  }, [eventoId]);

  // Bitácora (RF-39)
  const integrity = useAsync(() => verificarBitacora(), []);
  const ledger = useAsync(() => (eventoId ? getBitacora(eventoId) : Promise.resolve([])), [eventoId]);
  useEffect(() => {
    const id = setInterval(() => {
      ledger.reload();
      integrity.reload();
    }, 8000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventoId]);

  const rows = useMemo(() => {
    const r = asList(ledger.data, 'entradas', 'bitacora').map(ledgerRow);
    const t = (x) => (typeof x.ts === 'number' ? x.ts : Date.parse(x.ts));
    // Más recientes primero; si no hay fechas, se asume orden ascendente de la cadena.
    const sorted = r.every((x) => !Number.isNaN(t(x))) ? [...r].sort((a, b) => t(b) - t(a)) : [...r].reverse();
    return sorted.slice(0, 14);
  }, [ledger.data]);

  const cap = Number(aforo?.capacidad) || 0;
  const vendidos = Number(aforo?.vendidos) || 0;
  const ingresados = Number(aforo?.ingresados) || 0;
  const pct = aforo?.porcentaje != null ? Number(aforo.porcentaje) : cap ? (ingresados / cap) * 100 : 0;
  const integ = integrity.data;

  const liveText = live === 'live' ? 'En vivo, se actualiza cada 2 s' : live === 'polling' ? 'Se actualiza cada 3 s' : 'Conectando…';

  return (
    <main className="page page--wide aforo">
      <header className="page-head">
        <div className="page-head__text">
          <h1>Aforo</h1>
          <p className={`live-line ${live === 'live' ? 'is-live' : ''}`}>
            {aforo?.nombre ? `${aforo.nombre}. ` : ''}
            {liveText}
          </p>
        </div>
        <div className="field aforo-select">
          <label htmlFor="aforo-evento">Función</label>
          <select id="aforo-evento" className="select" value={eventoId} onChange={(e) => setEventoId(e.target.value)}>
            {!list.length && <option value="">{eventos.loading ? 'Cargando…' : 'No hay funciones'}</option>}
            {list.map((e) => (
              <option key={e.id} value={e.id}>
                {e.nombre}, {formatShortDate(e.fecha)}
              </option>
            ))}
          </select>
        </div>
      </header>

      {!eventoId && !eventos.loading ? (
        <StateBlock kind={eventos.error ? 'error' : 'empty'} icon="gauge" title={eventos.error ? 'No pudimos cargar las funciones' : 'No hay funciones publicadas'}>
          {eventos.error ? `${errorMessage(eventos.error)}. Recarga la página para intentarlo de nuevo.` : 'Publica una función desde Administración para ver su aforo.'}
        </StateBlock>
      ) : (
        <div className="aforo-grid">
          <section className="count" aria-live="polite" aria-labelledby="count-title">
            <h2 id="count-title" className="visually-hidden">
              Personas dentro
            </h2>
            {aforoError && !aforo ? (
              <StateBlock kind="error" title="Sin datos de aforo">
                {errorMessage(aforoError)}. Revisa que el servicio de acceso (M6) esté en línea.
              </StateBlock>
            ) : (
              <>
                <p className="count__num num">{aforo ? ingresados : '—'}</p>
                <p className="count__label">
                  {ingresados === 1 ? 'persona dentro' : 'personas dentro'} de {aforo ? cap : '—'} lugares
                </p>
                {aforo ? <p className="count__pct num">{pct.toFixed(pct < 10 && pct > 0 ? 1 : 0)} % de ocupación</p> : null}
                <CapacityBar capacidad={cap} vendidos={vendidos} ingresados={ingresados} />
                <dl className="figures">
                  <div className="figures__in">
                    <dt>Dentro</dt>
                    <dd className="num">{aforo ? ingresados : '—'}</dd>
                  </div>
                  <div className="figures__sold">
                    <dt>Vendidos</dt>
                    <dd className="num">{aforo ? vendidos : '—'}</dd>
                  </div>
                  <div>
                    <dt>Por llegar</dt>
                    <dd className="num">{aforo ? Math.max(0, vendidos - ingresados) : '—'}</dd>
                  </div>
                  <div>
                    <dt>Capacidad</dt>
                    <dd className="num">{aforo ? cap : '—'}</dd>
                  </div>
                </dl>
              </>
            )}
          </section>

          <section className="ledger" aria-labelledby="ledger-title">
            <div className="ledger__head">
              <h2 id="ledger-title" className="ledger__title">
                Bitácora de accesos
              </h2>
              <Button
                size="sm"
                variant="tinted"
                onClick={() => {
                  integrity.reload();
                  ledger.reload();
                }}
              >
                Verificar de nuevo
              </Button>
            </div>
            <p className={`chain ${integ ? (integ.integra ? 'chain--ok' : 'chain--bad') : ''}`}>
              <Icon name={integ && !integ.integra ? 'shieldOff' : 'chain'} />
              <span>
                {integrity.error && !integ ? (
                  <>
                    <strong>No se pudo verificar la cadena.</strong> {errorMessage(integrity.error)}.
                  </>
                ) : !integ ? (
                  <>Verificando la cadena: se recalcula cada hash y su HMAC…</>
                ) : integ.integra ? (
                  <>
                    <strong>Cadena íntegra.</strong> {integ.entradas} {integ.entradas === 1 ? 'entrada verificada' : 'entradas verificadas'}: cada una encadena el hash SHA-256 de la anterior y lleva su HMAC.
                  </>
                ) : (
                  <>
                    <strong>La bitácora fue alterada.</strong> Primer error en {typeof integ.primer_error === 'object' ? JSON.stringify(integ.primer_error) : String(integ.primer_error ?? '—')}. Avisa a la administración.
                  </>
                )}
              </span>
            </p>
            {ledger.error && !rows.length ? (
              <p className="muted">No pudimos leer la bitácora: {errorMessage(ledger.error)}.</p>
            ) : rows.length === 0 ? (
              <p className="muted">Todavía no hay lecturas registradas para esta función.</p>
            ) : (
              <div className="table-wrap">
                <table className="table ledger__table">
                  <thead>
                    <tr>
                      <th scope="col">Hora</th>
                      <th scope="col">Resultado</th>
                      <th scope="col">Boleto</th>
                      <th scope="col">Hash de la entrada</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.id ?? i}>
                        <td className="num">{r.ts ? formatTime(r.ts) : '—'}</td>
                        <td>
                          <Estado tone={VTONE[r.veredicto] || 'bad'}>{r.veredicto || '—'}</Estado>
                        </td>
                        <td className="mono">{r.ticket ? ellipsize(r.ticket, 6, 4) : '—'}</td>
                        <td className="mono">{r.hash ? ellipsize(r.hash, 10, 6) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
