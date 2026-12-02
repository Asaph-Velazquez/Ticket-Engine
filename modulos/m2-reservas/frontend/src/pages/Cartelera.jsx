/** RF-42 Cartelera: eventos publicados con disponibilidad y precio desde. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { listEventos } from '../api/catalog.js';
import { asList, errorMessage } from '../api/client.js';
import { Icon } from '../components/Icons.jsx';
import { Button, StateBlock } from '../components/ui.jsx';
import { useAsync } from '../hooks/useAsync.js';
import { formatDay } from '../lib/format.js';

/** "Desde $150" (sin centavos cuando son cero). */
const pesos = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', minimumFractionDigits: 0, maximumFractionDigits: 2 });
const formatDesde = (centavos) => pesos.format(Number(centavos) / 100);

/**
 * Vista previa del auditorio: arco de luz del escenario y filas de puntos. Los puntos atenuados son los lugares
 * ya tomados, en la misma proporción que la función (la distribución es ilustrativa; el mapa real está en la función).
 */
function ScenePreview({ id, capacidad, disponibles }) {
  const dots = useMemo(() => {
    const rows = [11, 12, 13, 14, 15, 16, 16];
    const total = rows.reduce((a, b) => a + b, 0);
    const takenRatio = capacidad > 0 ? Math.min(1, Math.max(0, (capacidad - (disponibles ?? capacidad)) / capacidad)) : 0;
    // Pseudoaleatorio estable por evento (los puntos no cambian de lugar al volver a la cartelera)
    let seed = [...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) || 1;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const taken = new Set();
    const goal = Math.round(total * takenRatio);
    let guard = 0;
    while (taken.size < goal && guard++ < 5000) taken.add(Math.floor(rand() * total));
    const out = [];
    let k = 0;
    rows.forEach((n, r) => {
      const R = 300 + r * 22;
      for (let i = 0; i < n; i++) {
        const dx = (i - (n - 1) / 2) * 19;
        out.push({ x: 200 + dx, y: 88 + r * 21 - (dx * dx) / (2 * R), taken: taken.has(k++) });
      }
    });
    return out;
  }, [id, capacidad, disponibles]);

  return (
    <div className="scene-preview" aria-hidden="true">
      <svg viewBox="0 0 400 250" preserveAspectRatio="xMidYMid meet">
        <defs>
          <linearGradient id={`arc-${id}`} x1="0" x2="1">
            <stop offset="0" stopColor="#9fc8ff" stopOpacity="0" />
            <stop offset="0.5" stopColor="#ffffff" />
            <stop offset="1" stopColor="#9fc8ff" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d="M70 30 Q200 62 330 30" fill="none" stroke={`url(#arc-${id})`} strokeWidth="2.2" strokeLinecap="round" />
        {dots.map((d, i) => (
          <rect key={i} x={d.x - 6} y={d.y - 5.5} width="12" height="11" rx="3.4" className={d.taken ? 'scene-dot is-taken' : 'scene-dot'} />
        ))}
      </svg>
    </div>
  );
}

function Funcion({ e }) {
  const soldOut = e.disponibles === 0;
  const low = e.disponibles != null && e.capacidad > 0 && e.disponibles / e.capacidad < 0.1;
  return (
    <li className="funcion">
      <div className="funcion__text">
        <p className="funcion__date">{formatDay(e.fecha)}</p>
        <h3 className="funcion__name">
          <Link to={`/eventos/${e.id}`}>{e.nombre}</Link>
        </h3>
        {e.hora_inicio && (
          <p className="funcion__time">
            {e.hora_inicio}
            {e.hora_fin ? ` a ${e.hora_fin}` : ''}
          </p>
        )}
        {e.descripcion && <p className="funcion__desc">{e.descripcion}</p>}
        <div className="funcion__buy">
          {e.precio_desde != null && <p className="funcion__price">Desde {formatDesde(e.precio_desde)}</p>}
          {/* Visual: todo el mosaico es el enlace del nombre (ver .funcion__name a::after) */}
          <span className={`btn ${soldOut ? 'btn--tinted' : 'btn--primary'}`} aria-hidden="true">
            {soldOut ? 'Ver el mapa' : 'Elegir asientos'}
          </span>
        </div>
        {e.capacidad != null && (
          <p className={`funcion__avail num ${soldOut ? 'bad-text' : low ? 'warn-text' : ''}`}>
            {soldOut ? 'Agotado' : `${e.disponibles ?? '—'} de ${e.capacidad} lugares libres`}
          </p>
        )}
      </div>
      <ScenePreview id={e.id} capacidad={e.capacidad} disponibles={e.disponibles} />
    </li>
  );
}

export default function Cartelera() {
  const { data, error, loading, reload } = useAsync(() => listEventos(), []);
  const eventos = asList(data, 'eventos').filter((e) => !e.estado || e.estado === 'PUBLICADO');

  return (
    <main className="cartelera">
      <section className="c-hero">
        <div className="c-hero__glow" aria-hidden="true" />
        <h1 className="c-hero__title">Funciones en el auditorio</h1>
        <p className="c-hero__lead">Elige tu asiento en el mapa en vivo. Cada boleto va firmado y su código QR cambia cada 15 segundos.</p>
      </section>

      <section className="c-list" aria-labelledby="proximas">
        <h2 id="proximas" className="visually-hidden">
          Próximas funciones
        </h2>

        {loading && !data && (
          <div aria-busy="true">
            <div className="placeholder funcion-placeholder" />
          </div>
        )}

        {error && !data && (
          <StateBlock
            kind="error"
            title="No pudimos cargar la cartelera"
            action={
              <Button variant="tinted" onClick={reload}>
                <Icon name="refresh" /> Reintentar
              </Button>
            }
          >
            {errorMessage(error)}. Revisa que el servicio de cartelera (M2) esté en línea y vuelve a intentarlo.
          </StateBlock>
        )}

        {!loading && !error && eventos.length === 0 && (
          <StateBlock icon="calendar" title="Todavía no hay funciones publicadas">
            Cuando la administración publique una función, aparecerá aquí con su mapa de asientos.
          </StateBlock>
        )}

        {eventos.length > 0 && (
          <ol className="funciones">
            {eventos.map((e) => (
              <Funcion key={e.id} e={e} />
            ))}
          </ol>
        )}
      </section>
    </main>
  );
}
