/**
 * RF-43 Mapa interactivo · RF-44/45 Bloqueo temporal con lock_token firmado ·
 * RF-46 Integridad del mapa (HMAC por conexión) · RF-47 Actualizaciones en vivo (WebSocket).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { bloquearAsientos, getEvento, liberarAsientos } from '../api/catalog.js';
import { errorMessage } from '../api/client.js';
import { Icon } from '../components/Icons.jsx';
import SeatMap from '../components/SeatMap.jsx';
import { useToast } from '../components/Toast.jsx';
import { Button, Digits, Estado, Notice, StateBlock } from '../components/ui.jsx';
import { useAsync } from '../hooks/useAsync.js';
import { useNow } from '../hooks/useNow.js';
import { useSeatFeed } from '../hooks/useSeatFeed.js';
import { clearCheckout, decodeLockToken, loadCheckout, lockExpiryMs, saveCheckout } from '../lib/checkout.js';
import { formatCountdown, formatMoney, formatWhen, zoneLabel } from '../lib/format.js';

const MAX_SEATS = 6;

/** RF-46/47: estado del mapa en vivo como una línea discreta con un icono. */
function IntegrityLine({ status, stats }) {
  const live = status === 'live';
  return (
    <p className={`integrity ${live ? 'integrity--live' : ''} ${stats.rejected > 0 ? 'integrity--bad' : ''}`} aria-live="polite">
      <Icon name={stats.rejected > 0 ? 'shieldOff' : 'shield'} />
      <span>
        {live ? (
          <>
            Integridad verificada: {stats.verified} {stats.verified === 1 ? 'actualización firmada' : 'actualizaciones firmadas'} con HMAC
          </>
        ) : status === 'unavailable' ? (
          'Sin actualizaciones en vivo. Recarga la página para ver los cambios.'
        ) : status === 'connecting' ? (
          'Conectando con el mapa en vivo…'
        ) : (
          'Se perdió la conexión en vivo. Reconectando…'
        )}
        {stats.rejected > 0 && (
          <span className="bad-text" title={stats.lastReason || ''}>
            {' '}
            {stats.rejected} {stats.rejected === 1 ? 'mensaje rechazado' : 'mensajes rechazados'} porque su firma no coincidía.
          </span>
        )}
      </span>
    </p>
  );
}

function Legend() {
  return (
    <ul className="legend" aria-label="Simbología del mapa">
      <li>
        <span className="swatch swatch--disponible" /> Disponible
      </li>
      <li>
        <span className="swatch swatch--selected" /> Tu selección
      </li>
      <li>
        <span className="swatch swatch--mine" /> Apartado por ti
      </li>
      <li>
        <span className="swatch swatch--bloqueado" /> Apartado por otra persona
      </li>
      <li>
        <span className="swatch swatch--vendido" /> Vendido
      </li>
    </ul>
  );
}

const seatName = (fila, numero) => `${fila}-${numero}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export default function Evento() {
  const { id } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { isAuthenticated, role } = useAuth();
  const { data, error, loading, reload } = useAsync(() => getEvento(id), [id]);

  const [estados, setEstados] = useState(() => new Map());
  const [selected, setSelected] = useState(() => new Set());
  const [lock, setLock] = useState(() => {
    const c = loadCheckout();
    return c && String(c.evento?.id) === String(id) && lockExpiryMs(c.lock) > Date.now() ? c.lock : null;
  });
  const [busy, setBusy] = useState(false);
  const now = useNow(500);

  const evento = data?.evento;
  const zonas = data?.zonas || [];
  const asientos = data?.asientos || [];
  const seatIndex = useMemo(() => new Map(asientos.map((a) => [String(a.id), a])), [asientos]);
  const zonaIndex = useMemo(() => new Map(zonas.map((z) => [String(z.id), z])), [zonas]);
  const mine = useMemo(() => new Set((lock?.asientos || []).map((a) => String(a.id)).concat((decodeLockToken(lock?.lock_token)?.asiento_ids || []).map(String))), [lock]);

  // Estados iniciales del GET; el WebSocket los sobrescribe con datos verificados.
  useEffect(() => {
    if (data?.asientos) setEstados(new Map(data.asientos.map((a) => [String(a.id), a.estado])));
  }, [data]);

  const onSnapshot = useCallback((payload) => {
    setEstados(new Map((payload.asientos || []).map((a) => [String(a.id), a.estado])));
  }, []);

  // Refs para decidir dentro del callback del WebSocket sin depender de renders pendientes.
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const lockingRef = useRef(new Set()); // asientos de un bloqueo propio en curso: su eco por WS no es "otra persona"

  const onUpdate = useCallback(
    (p) => {
      const sid = String(p.asiento_id);
      setEstados((prev) => {
        const next = new Map(prev);
        next.set(sid, p.estado);
        return next;
      });
      if (p.estado !== 'DISPONIBLE' && selectedRef.current.has(sid) && !lockingRef.current.has(sid)) {
        const seat = seatIndex.get(sid);
        toast.warn(`Alguien más tomó el asiento ${seat ? `${seat.fila}-${seat.numero}` : ''}. Lo quitamos de tu selección.`);
        setSelected((prev) => {
          const next = new Set(prev);
          next.delete(sid);
          return next;
        });
      }
    },
    [seatIndex, toast],
  );

  const { status, stats } = useSeatFeed(id, { onSnapshot, onUpdate, enabled: !!evento });

  // Expiración del apartado (RF-45/48): al vencer, el servidor libera; aquí se limpia la vista.
  const expMs = lock ? lockExpiryMs(lock) : null;
  const secondsLeft = expMs ? Math.max(0, Math.round((expMs - now) / 1000)) : 0;
  useEffect(() => {
    if (lock && expMs && now >= expMs) {
      setLock(null);
      clearCheckout();
      toast.warn('Tu apartado expiró y los asientos se liberaron.');
    }
  }, [lock, expMs, now, toast]);

  const toggle = useCallback(
    (seat) => {
      const sid = String(seat.id);
      const cur = selectedRef.current;
      if (!cur.has(sid) && cur.size >= MAX_SEATS) {
        toast.info(`Puedes apartar hasta ${MAX_SEATS} asientos por compra.`);
        return;
      }
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(sid)) next.delete(sid);
        else if (next.size < MAX_SEATS) next.add(sid);
        return next;
      });
    },
    [toast],
  );

  const selectedSeats = [...selected].map((sid) => seatIndex.get(sid)).filter(Boolean);
  const estimate = selectedSeats.reduce((sum, s) => sum + (zonaIndex.get(String(s.zona_id))?.precio_centavos || 0), 0);
  const canBuy = !isAuthenticated || ['buyer', 'admin'].includes(role); // POST /api/asientos/bloquear: buyer|admin (§4)

  const apartar = async () => {
    if (!isAuthenticated) {
      navigate(`/login?next=${encodeURIComponent(`/eventos/${id}`)}`);
      return;
    }
    setBusy(true);
    lockingRef.current = new Set(selectedSeats.map((s) => String(s.id)));
    try {
      const r = await bloquearAsientos(evento.id, selectedSeats.map((s) => s.id));
      const lockData = {
        ...r,
        ttl_seconds: Math.max(60, Math.round(((lockExpiryMs(r) ?? Date.now() + 600000) - Date.now()) / 1000)),
        asientos:
          r.asientos ||
          selectedSeats.map((s) => ({ id: s.id, zona: zonaIndex.get(String(s.zona_id))?.nombre, fila: s.fila, numero: s.numero, precio_centavos: zonaIndex.get(String(s.zona_id))?.precio_centavos })),
      };
      setLock(lockData);
      setSelected(new Set());
      saveCheckout({ lock: lockData, evento: { id: evento.id, nombre: evento.nombre, fecha: evento.fecha, hora_inicio: evento.hora_inicio, hora_fin: evento.hora_fin } });
      toast.ok(`Apartaste ${plural(lockData.asientos.length, 'asiento', 'asientos')}. Tienes ${Math.round(lockData.ttl_seconds / 60)} minutos para pagar.`);
    } catch (err) {
      if (err.status === 409) {
        toast.error('Alguien apartó uno de esos asientos antes que tú. Elige otros y vuelve a apartar.');
        reload();
      } else toast.error(errorMessage(err));
      lockingRef.current = new Set(); // en éxito se conserva: los ecos por WS pueden llegar después de la respuesta
    } finally {
      setBusy(false);
    }
  };

  const liberar = async () => {
    setBusy(true);
    try {
      await liberarAsientos(lock.lock_token);
      toast.info('Liberaste tus asientos.');
    } catch (err) {
      if (err.status !== 404 && err.status !== 409) toast.error(errorMessage(err));
    } finally {
      setLock(null);
      clearCheckout();
      setBusy(false);
    }
  };

  // En pantallas angostas el mapa se desplaza a lo ancho: se abre centrado en el pasillo.
  const scrollRef = useRef(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && el.scrollWidth > el.clientWidth) el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
  }, [evento?.id, asientos.length]);

  if (loading && !data) {
    return (
      <main className="page page--wide evento">
        <div className="placeholder evento-ph evento-ph--head" />
        <div className="placeholder evento-ph evento-ph--map" />
      </main>
    );
  }

  if (error || !evento) {
    return (
      <main className="page page--narrow">
        <StateBlock
          kind="error"
          title={error?.status === 404 ? 'Esta función no existe' : 'No pudimos cargar la función'}
          action={
            <>
              <Link className="btn btn--primary" to="/">
                Volver a la cartelera
              </Link>
              {error?.status !== 404 && <Button onClick={reload}>Reintentar</Button>}
            </>
          }
        >
          {error ? `${errorMessage(error)}.` : 'El servicio no devolvió datos de la función.'} {error?.status === 404 ? 'Puede que la hayan cancelado; revisa la cartelera.' : 'Vuelve a intentarlo en unos segundos.'}
        </StateBlock>
      </main>
    );
  }

  const lockTotal = lock?.total_centavos ?? (lock?.asientos || []).reduce((s, a) => s + (a.precio_centavos || 0), 0);
  const lockPayload = decodeLockToken(lock?.lock_token);
  const ttlTotal = lock?.ttl_seconds || 600;
  const lockSeats = lock?.asientos || [];
  const compact = (lock ? lockSeats : selectedSeats).map((s) => seatName(s.fila, s.numero)).join(', ');

  const count = lock ? lockSeats.length : selectedSeats.length;

  return (
    <main className="page page--wide evento">
      <Link to="/" className="back-link">
        <Icon name="chevronLeft" />
        Cartelera
      </Link>
      <header className="evento__head">
        <p className="evento__when">{formatWhen(evento.fecha, evento.hora_inicio, evento.hora_fin)}</p>
        <h1 className="evento__title">{evento.nombre}</h1>
        {evento.descripcion && <p className="evento__desc">{evento.descripcion}</p>}
        {evento.estado && evento.estado !== 'PUBLICADO' && (
          <p>
            <Estado estado={evento.estado} />
          </p>
        )}
      </header>

      <div className="evento__grid">
        <section className="map" aria-labelledby="mapa-titulo">
          <h2 id="mapa-titulo" className="visually-hidden">
            Mapa del auditorio
          </h2>
          <div className="map-scroll" ref={scrollRef}>
            <SeatMap zonas={zonas} asientos={asientos} estados={estados} selected={selected} mine={mine} onToggle={toggle} locked={!!lock || busy} />
          </div>
          <div className="map__foot">
            <p className="map__hint">Desliza el mapa hacia los lados para ver todos los asientos.</p>
            <Legend />
            <IntegrityLine status={status} stats={stats} />
          </div>
        </section>

        <aside className={`sel ${lock ? 'sel--locked' : ''} ${count > 0 ? 'sel--filled' : ''}`} aria-live="polite" aria-label="Tu selección">
          <div className="sel__grabber" aria-hidden="true" />
          {lock ? (
            <div className="sel__inner">
              <div className="sel__head">
                <h2 className="sel__title">Asientos apartados</h2>
                <p className="sel__timer" aria-label={`Quedan ${formatCountdown(secondsLeft)} para pagar`}>
                  <Digits value={formatCountdown(secondsLeft)} className={secondsLeft < 60 ? 'bad-text' : ''} />
                  <span>para pagar</span>
                </p>
              </div>
              <div className="sel__bar" aria-hidden="true">
                <span style={{ transform: `scaleX(${Math.min(1, secondsLeft / ttlTotal)})` }} />
              </div>
              <p className="sel__compact">{compact}</p>
              <ul className="sel__list">
                {lockSeats.map((a) => (
                  <li key={a.id}>
                    <span>
                      {zoneLabel(a.zona)}, fila {a.fila}, asiento {a.numero}
                    </span>
                    <span className="num">{formatMoney(a.precio_centavos)}</span>
                  </li>
                ))}
              </ul>
              <p className="sel__total">
                <span>Total</span>
                <strong className="num">{formatMoney(lockTotal)}</strong>
              </p>
              <div className="sel__actions">
                <Button variant="primary" size="lg" block onClick={() => navigate('/checkout')}>
                  Continuar al pago
                </Button>
                <Button variant="ghost" block onClick={liberar} loading={busy}>
                  Liberar asientos
                </Button>
              </div>
              <p className="sel__note">
                El servidor firmó tu apartado con HMAC-SHA256
                {lockPayload?.jti ? (
                  <>
                    {' '}
                    (comprobante <code>{String(lockPayload.jti).slice(0, 8)}</code>)
                  </>
                ) : null}
                . Nadie más puede tomar estos asientos mientras corre el tiempo.
              </p>
            </div>
          ) : (
            <div className="sel__inner">
              <div className="sel__head">
                <h2 className="sel__title">Tu selección</h2>
                <span className="sel__count num">
                  {selected.size} de {MAX_SEATS}
                </span>
              </div>
              {selectedSeats.length === 0 ? (
                <p className="sel__empty">Toca un asiento libre en el mapa para elegirlo. Puedes apartar hasta {MAX_SEATS} por compra.</p>
              ) : (
                <>
                  <p className="sel__compact">{compact}</p>
                  <ul className="sel__list">
                    {selectedSeats.map((s) => {
                      const z = zonaIndex.get(String(s.zona_id));
                      return (
                        <li key={s.id}>
                          <span>
                            {zoneLabel(z?.nombre)}, fila {s.fila}, asiento {s.numero}
                          </span>
                          <span className="sel__price">
                            <span className="num">{formatMoney(z?.precio_centavos)}</span>
                            <button className="link-btn" onClick={() => toggle(s)} aria-label={`Quitar el asiento ${seatName(s.fila, s.numero)}`}>
                              Quitar
                            </button>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="sel__total">
                    <span>Total estimado</span>
                    <strong className="num">{formatMoney(estimate)}</strong>
                  </p>
                </>
              )}
              {!canBuy ? (
                <Notice>Tu cuenta es de {role}; solo los compradores pueden apartar asientos. Entra con una cuenta de comprador.</Notice>
              ) : (
                <div className="sel__actions">
                  <Button variant="primary" size="lg" block disabled={selectedSeats.length === 0 || evento.estado === 'CANCELADO'} loading={busy} onClick={apartar}>
                    {!isAuthenticated
                      ? 'Inicia sesión para apartar'
                      : selectedSeats.length === 0
                        ? 'Apartar asientos'
                        : `Apartar ${plural(selectedSeats.length, 'asiento', 'asientos')}`}
                  </Button>
                </div>
              )}
              <p className="sel__note sel__note--secondary">El total final lo calcula el servidor con la tarifa oficial de cada zona; el navegador no puede cambiarlo.</p>
            </div>
          )}
        </aside>
      </div>
    </main>
  );
}
