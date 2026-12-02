/**
 * Detalle del boleto con QR dinámico — RF-23 contenido `B1~jws~session_id~exp~w~mac`,
 * RF-24 rotación cada 15 s alineada a la ventana con contador y barra,
 * RF-25 barrido animado + reloj vivo para que una captura de pantalla sea evidente y caduque.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { errorMessage } from '../api/client.js';
import { getOfflineProfile } from '../api/session.js';
import { ellipsize } from '../crypto/encoding.js';
import { decodeJws } from '../crypto/jws.js';
import { QR_WINDOW_SECONDS, generateDynamicQr, msUntilNextWindow } from '../crypto/qr.js';
import QrCanvas from '../components/QrCanvas.jsx';
import { Glyph, Icon } from '../components/Icons.jsx';
import { Button, Digits, Notice, StateBlock } from '../components/ui.jsx';
import { clockOffsetMs, nowMs } from '../lib/clock.js';
import { folio, formatShortDate, formatTime, zoneLabel } from '../lib/format.js';
import { getQrSession, loadCachedTickets, syncTickets, ticketView } from '../lib/walletSync.js';
import { SignatureSeal, useVerifications } from './Wallet.jsx';

/** Rota el QR justo en el cambio de ventana (no con un intervalo fijo que se desfasaría). */
function useDynamicQr({ session, ticket, active }) {
  const [qr, setQr] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!session || !ticket || !active) return undefined;
    let timer;
    let alive = true;
    const tick = async () => {
      try {
        const r = await generateDynamicQr(
          { sessionKey: session.key, ticketId: ticket.ticket_id, jws: ticket.jws, sessionId: session.session_id, exp: session.exp },
          nowMs(),
        );
        if (alive) setQr(r);
      } catch (e) {
        if (alive) setError(e);
      }
      if (alive) timer = setTimeout(tick, msUntilNextWindow(nowMs()) + 25);
    };
    tick();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        clearTimeout(timer);
        tick();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [session, ticket, active]);
  return { qr, error };
}

/** Contador suave (rAF) de los segundos restantes de la ventana: barra delgada, segundos y reloj vivo (RF-24/25). */
function WindowCountdown() {
  const barRef = useRef(null);
  const [secs, setSecs] = useState(QR_WINDOW_SECONDS);
  const [clock, setClock] = useState(formatTime(nowMs()));
  useEffect(() => {
    let raf;
    let lastSec = -1;
    const loop = () => {
      const left = msUntilNextWindow(nowMs());
      if (barRef.current) barRef.current.style.transform = `scaleX(${left / (QR_WINDOW_SECONDS * 1000)})`;
      const s = Math.ceil(left / 1000);
      if (s !== lastSec) {
        lastSec = s;
        setSecs(s);
        setClock(formatTime(nowMs()));
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className={`qr-timer ${secs <= 3 ? 'is-low' : ''}`}>
      <div className="qr-timer__bar" aria-hidden="true">
        <span ref={barRef} />
      </div>
      <div className="qr-timer__row">
        <span className="qr-timer__text">
          Cambia en <Digits value={secs} /> s<span className="visually-hidden">. El código cambia en {secs} segundos.</span>
        </span>
        <span className="qr-timer__clock num" aria-hidden="true">
          {clock}
        </span>
      </div>
    </div>
  );
}

export default function Ticket() {
  const { ticketId } = useParams();
  const { user, isAuthenticated } = useAuth();
  const profile = user || getOfflineProfile();
  const userId = profile?.id;
  const [ticket, setTicket] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [session, setSession] = useState(null);
  const [sessionError, setSessionError] = useState(null);
  const [flip, setFlip] = useState(false);
  const qrBoxRef = useRef(null);
  // En escritorio hay espacio al lado del boleto: los detalles criptográficos empiezan abiertos.
  const [detailsOpen, setDetailsOpen] = useState(() => typeof window !== 'undefined' && window.matchMedia?.('(min-width: 900px)').matches);

  useEffect(() => {
    if (!userId) return;
    let alive = true;
    (async () => {
      const cached = await loadCachedTickets(userId);
      const local = cached.tickets.find((t) => t.ticket_id === ticketId);
      if (local && alive) {
        setTicket(local);
        setLoading(false);
      }
      if (isAuthenticated) {
        const r = await syncTickets(userId);
        const fresh = r.tickets.find((t) => t.ticket_id === ticketId);
        if (!alive) return;
        if (fresh) setTicket(fresh);
        else if (!local) setLoadError(r.error || new Error('Este boleto no está en tu wallet'));
      } else if (!local) setLoadError(new Error('Este boleto no está en la copia local'));
      if (alive) setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [userId, ticketId, isAuthenticated]);

  const loadSession = async (forceNew = false) => {
    setSessionError(null);
    try {
      setSession(await getQrSession(userId, { forceNew }));
    } catch (e) {
      setSessionError(e);
    }
  };

  useEffect(() => {
    if (userId && ticket) loadSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, ticket?.ticket_id]);

  const verifications = useVerifications(ticket ? [ticket] : []);
  const verification = ticket ? verifications[ticket.ticket_id] : null;
  const decoded = useMemo(() => {
    try {
      return ticket ? decodeJws(ticket.jws) : null;
    } catch {
      return null;
    }
  }, [ticket]);

  const estado = (ticket?.estado || 'ACTIVO').toUpperCase();
  const active = estado === 'ACTIVO' && verification?.valid !== false;
  const { qr, error: qrError } = useDynamicQr({ session, ticket, active });

  useEffect(() => {
    if (!qr) return undefined;
    setFlip(true);
    const t = setTimeout(() => setFlip(false), 380);
    return () => clearTimeout(t);
  }, [qr?.w]);

  // Mantener la pantalla encendida mientras se muestra el QR (si el navegador lo permite).
  useEffect(() => {
    let lock;
    navigator.wakeLock?.request?.('screen').then((l) => (lock = l)).catch(() => {});
    return () => lock?.release?.().catch?.(() => {});
  }, []);

  if (!userId) {
    return (
      <main className="page page--narrow">
        <StateBlock icon="wallet" title="Inicia sesión para ver tu boleto" action={<Link className="btn btn--primary" to="/login">Iniciar sesión</Link>} />
      </main>
    );
  }
  if (loading && !ticket) {
    return (
      <main className="page ticket-page">
        <div className="placeholder pass-placeholder pass-placeholder--tall" />
      </main>
    );
  }
  if (!ticket) {
    return (
      <main className="page page--narrow">
        <StateBlock kind="error" title="No encontramos este boleto" action={<Link className="btn btn--primary" to="/wallet">Volver a mis boletos</Link>}>
          {errorMessage(loadError)}. Sincroniza Mis boletos y ábrelo de nuevo desde la lista.
        </StateBlock>
      </main>
    );
  }

  const v = ticketView(ticket, decoded?.payload);
  const sessionExpired = session && Number(session.exp) * 1000 < nowMs();
  const holder = profile.nombre || profile.email;

  const field = (label, value, cls = '') => (
    <div className={`pass-field ${cls}`}>
      <dt className="pass-field__label">{label}</dt>
      <dd className="pass-field__value">{value}</dd>
    </div>
  );

  return (
    <main className="page ticket-page">
      <Link to="/wallet" className="back-link">
        <Icon name="chevronLeft" />
        Mis boletos
      </Link>

      <div className="ticket-layout">
        <article className={`pass pass--ticket ${!active ? 'pass--inactive' : ''}`} aria-label={`Boleto para ${v.evento}, fila ${v.fila}, asiento ${v.numero}`}>
          {active && <div className="pass__sheen" aria-hidden="true" />}
          <div className="pass__head">
            <span className="pass__brand">
              <Glyph size={18} />
              Taquilla ESCOM
            </span>
            <div className="pass-field pass-field--end">
              <span className="pass-field__label">Fecha</span>
              <span className="pass-field__value">{formatShortDate(v.fecha)}</span>
            </div>
          </div>

          <h1 className="pass__event">{v.evento}</h1>

          <dl className="pass__fields pass__fields--seat">
            {field('Zona', zoneLabel(v.zona), 'pass-field--grow')}
            {field('Fila', v.fila)}
            {field('Asiento', v.numero)}
          </dl>
          <dl className="pass__fields">
            {field('Hora', v.inicio || '—')}
            {field('Auditorio', 'ESCOM-IPN', 'pass-field--grow')}
          </dl>

          {estado === 'ACTIVO' && <SignatureSeal result={verification} className="pass__seal" />}

          <div className="pass__code">
            {estado !== 'ACTIVO' ? (
              <div className="pass__void">
                <svg viewBox="0 0 64 64" className="pass__void-mark" aria-hidden="true">
                  <circle cx="32" cy="32" r="29" />
                  <path d="M20 33l8 8 16-17" />
                </svg>
                <p className="pass__void-title">{estado === 'USADO' ? 'Ya ingresó' : zoneLabel(estado)}</p>
                <p className="pass__void-text">{estado === 'USADO' ? 'Este boleto ya se usó para entrar. El código no se muestra de nuevo.' : 'Este boleto ya no es válido para entrar.'}</p>
              </div>
            ) : verification && !verification.valid && !verification.error ? (
              <Notice kind="error" icon="shieldOff">
                La firma de este boleto no es válida ({verification.reason}). No lo presentes en la entrada; escribe a la taquilla para revisarlo.
              </Notice>
            ) : sessionError && !session ? (
              <div className="stack stack--sm">
                <Notice kind="warn" icon="wifiOff">
                  No pudimos preparar el código: {errorMessage(sessionError)}. La primera vez en este dispositivo necesitas conexión.
                </Notice>
                {isAuthenticated && (
                  <Button variant="tinted" onClick={() => loadSession(true)}>
                    Reintentar
                  </Button>
                )}
              </div>
            ) : !qr ? (
              <div className="qr-box">
                <div className="qr-placeholder" />
              </div>
            ) : (
              <>
                <div className="qr-box" ref={qrBoxRef}>
                  <div className={`qr-shield ${flip ? 'is-flipping' : ''}`}>
                    <QrCanvas value={qr.content} size={300} fitRef={qrBoxRef} label={`Código QR del boleto, ventana ${qr.w}`} />
                  </div>
                </div>
                <WindowCountdown />
                {/* RF-25: barrido de luz holográfica. Tinte claro con multiply: los módulos negros siguen negros. */}
                <div className="qr-sweep" aria-hidden="true" />
              </>
            )}
            {sessionExpired && <Notice kind="warn">La sesión del código venció. Conéctate a internet para renovarla.</Notice>}
            {qrError && <Notice kind="error">{errorMessage(qrError)}</Notice>}
          </div>

          <p className="pass__holder">
            <span className="pass__holder-name">{holder}</span>
            <span>
              Folio <span className="mono">{folio(ticket.ticket_id)}</span>
            </span>
          </p>
        </article>

        <aside className="ticket-side">
          <section className="ticket-side__block">
            <h2 className="ticket-side__title">En la entrada</h2>
            <p>
              Sube el brillo y muestra este código al personal de la puerta. Cambia cada {QR_WINDOW_SECONDS} segundos, así que una captura de pantalla deja de servir en menos de medio minuto.
            </p>
            {session?.source === 'cache' && <p className="muted">Este código se generó sin conexión con la llave de sesión guardada en tu teléfono; la puerta lo valida igual.</p>}
          </section>

          <details className="fold" open={detailsOpen} onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
            <summary>Detalles criptográficos</summary>
            <div className="fold__body">
              <dl className="kv">
                <div>
                  <dt>Boleto (jti)</dt>
                  <dd className="mono">{ticket.ticket_id}</dd>
                </div>
                <div>
                  <dt>Algoritmo</dt>
                  <dd>
                    {decoded?.header?.alg}, tipo {decoded?.header?.typ}
                  </dd>
                </div>
                <div>
                  <dt>kid del emisor</dt>
                  <dd className="mono">{ellipsize(decoded?.header?.kid, 16, 8)}</dd>
                </div>
                <div>
                  <dt>payload_hash</dt>
                  <dd className="mono">{verification?.payloadHash || '…'}</dd>
                </div>
                <div>
                  <dt>Emisor</dt>
                  <dd className="mono">{decoded?.payload?.iss}</dd>
                </div>
                <div>
                  <dt>Audiencia</dt>
                  <dd className="mono">{decoded?.payload?.aud}</dd>
                </div>
                <div>
                  <dt>Titular (sub)</dt>
                  <dd className="mono">{ellipsize(decoded?.payload?.sub, 16, 8)}</dd>
                </div>
                {session && (
                  <div>
                    <dt>Sesión del QR</dt>
                    <dd>
                      <span className="mono">{session.session_id}</span>, vence a las {formatTime(Number(session.exp) * 1000)}
                    </dd>
                  </div>
                )}
                {qr && (
                  <>
                    <div>
                      <dt>Ventana w</dt>
                      <dd className="mono">{qr.w}</dd>
                    </div>
                    <div>
                      <dt>MAC (HMAC-SHA256)</dt>
                      <dd className="mono">{qr.mac}</dd>
                    </div>
                  </>
                )}
                {clockOffsetMs() !== 0 && (
                  <div>
                    <dt>Ajuste de reloj</dt>
                    <dd>{(clockOffsetMs() / 1000).toFixed(1)} s respecto al servidor</dd>
                  </div>
                )}
              </dl>
            </div>
          </details>
        </aside>
      </div>
    </main>
  );
}
