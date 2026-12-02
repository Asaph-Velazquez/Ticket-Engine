/**
 * RF-19/20 Wallet del comprador · RF-21 copia local cifrada (AES-GCM, llave no exportable) ·
 * RF-22 verificación offline de la firma ES256 de cada boleto.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { errorMessage } from '../api/client.js';
import { getOfflineProfile } from '../api/session.js';
import { decodeJws } from '../crypto/jws.js';
import { Icon } from '../components/Icons.jsx';
import { Button, Notice, StateBlock } from '../components/ui.jsx';
import { formatWhen, relativeTime, zoneLabel } from '../lib/format.js';
import { loadCachedTickets, syncTickets, ticketView, verifyTicket } from '../lib/walletSync.js';

/** RF-22: resultado de la verificación ES256 como una línea con sello (no una pastilla ni un sello de tinta). */
export function SignatureSeal({ result, className = '' }) {
  if (!result) {
    return (
      <span className={`seal seal--pending ${className}`}>
        <span className="spinner spinner--xs" /> Verificando firma
      </span>
    );
  }
  if (result.error)
    return (
      <span className={`seal seal--warn ${className}`} title={result.error}>
        <Icon name="alert" /> Sin llave para verificar
      </span>
    );
  return result.valid ? (
    <span className={`seal ${className}`} title={`Firma ES256 del emisor (kid ${result.kid || 'desconocido'})`}>
      <Icon name="seal" />
      <span>Firma verificada</span>
      <span className="seal__alg">ES256</span>
    </span>
  ) : (
    <span className={`seal seal--bad ${className}`} title={result.reason}>
      <Icon name="shieldOff" />
      <span>Firma inválida</span>
    </span>
  );
}

export function useVerifications(tickets) {
  const [results, setResults] = useState({});
  const key = tickets.map((t) => `${t.ticket_id}:${t.jws?.length}`).join('|');
  useEffect(() => {
    let alive = true;
    (async () => {
      for (const t of tickets) {
        let r;
        try {
          r = await verifyTicket(t.jws);
        } catch (e) {
          r = { error: errorMessage(e) };
        }
        if (!alive) return;
        setResults((prev) => ({ ...prev, [t.ticket_id]: r }));
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return results;
}

function PassCard({ t, verification, index, total }) {
  const payload = useMemo(() => {
    try {
      return decodeJws(t.jws).payload;
    } catch {
      return null;
    }
  }, [t.jws]);
  const v = ticketView(t, payload);
  const estado = (t.estado || 'ACTIVO').toUpperCase();
  const activo = estado === 'ACTIVO';
  return (
    // En el teléfono la pila se dibuja al revés (el primer boleto activo queda completo, abajo): z-index decreciente.
    <li className="passes__item" style={{ zIndex: total - index }}>
      <Link
        to={`/wallet/${encodeURIComponent(t.ticket_id)}`}
        className={`pass pass-card pass--tone-${index % 3} ${activo ? '' : 'pass--inactive'}`}
        aria-label={`${v.evento}, ${formatWhen(v.fecha, v.inicio)}. ${zoneLabel(v.zona)}, fila ${v.fila}, asiento ${v.numero}. ${activo ? 'Mostrar QR' : 'Ya ingresó; ver detalle'}`}
      >
        <div className="pass__head">
          <div className="pass-card__title">
            <h2 className="pass-card__name">{v.evento}</h2>
            <p className="pass-card__when">{formatWhen(v.fecha, v.inicio)}</p>
          </div>
          <div className="pass-field pass-field--end">
            <span className="pass-field__label">Asiento</span>
            <span className="pass-field__value">
              {v.fila}-{v.numero}
            </span>
          </div>
        </div>
        <dl className="pass__fields">
          <div className="pass-field">
            <dt className="pass-field__label">Zona</dt>
            <dd className="pass-field__value">{zoneLabel(v.zona)}</dd>
          </div>
          <div className="pass-field">
            <dt className="pass-field__label">Fila</dt>
            <dd className="pass-field__value">{v.fila}</dd>
          </div>
          <div className="pass-field">
            <dt className="pass-field__label">Hora</dt>
            <dd className="pass-field__value">{v.inicio || '—'}</dd>
          </div>
        </dl>
        <div className="pass-card__foot">
          {activo ? <SignatureSeal result={verification} /> : <span className="seal seal--muted">{estado === 'USADO' ? 'Ya ingresó' : zoneLabel(estado)}</span>}
          <span className="pass-card__open">{activo ? 'Mostrar QR' : 'Ver detalle'}</span>
        </div>
      </Link>
    </li>
  );
}

export default function Wallet() {
  const { user, isAuthenticated } = useAuth();
  const profile = user || getOfflineProfile();
  const userId = profile?.id;
  const [state, setState] = useState({ tickets: [], loading: true, source: null, syncedAt: null, error: null, tampered: 0 });

  const refresh = async () => {
    if (!userId) return;
    setState((s) => ({ ...s, loading: true }));
    const r = isAuthenticated ? await syncTickets(userId) : { ...(await loadCachedTickets(userId)), source: 'cache' };
    setState({ tickets: r.tickets || [], loading: false, source: r.source, syncedAt: r.syncedAt, error: r.error || null, tampered: r.tampered || 0 });
  };

  useEffect(() => {
    if (!userId) return;
    let alive = true;
    // 1) copia local al instante; 2) servidor
    loadCachedTickets(userId).then((c) => {
      if (alive && c.tickets.length) setState((s) => (s.source === 'server' ? s : { ...s, tickets: c.tickets, source: 'cache', syncedAt: c.syncedAt, tampered: c.tampered }));
    });
    refresh();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, isAuthenticated]);

  const tickets = useMemo(() => {
    const order = { ACTIVO: 0, USADO: 1 };
    return [...state.tickets].sort((a, b) => (order[a.estado] ?? 2) - (order[b.estado] ?? 2) || String(b.recibido_en || '').localeCompare(String(a.recibido_en || '')));
  }, [state.tickets]);
  const verifications = useVerifications(tickets);

  if (!userId) {
    return (
      <main className="page page--narrow">
        <StateBlock icon="wallet" title="Inicia sesión para ver tus boletos" action={<Link className="btn btn--primary" to="/login?next=/wallet">Iniciar sesión</Link>}>
          Tus boletos se guardan cifrados en este dispositivo después de tu primera sesión.
        </StateBlock>
      </main>
    );
  }

  const offline = state.source === 'cache';

  return (
    <main className="page wallet">
      <header className="page-head">
        <div className="page-head__text">
          <h1>Mis boletos</h1>
          <p>Cada boleto lleva la firma del emisor. Tu navegador la comprueba aunque no tengas conexión.</p>
        </div>
        <div className="wallet-sync">
          <span className={offline ? 'warn-text' : 'muted'}>
            {offline ? 'Copia cifrada de este dispositivo' : 'Sincronizado'}
            {state.syncedAt ? `, ${relativeTime(state.syncedAt)}` : ''}
          </span>
          {isAuthenticated && (
            <Button size="sm" onClick={refresh} loading={state.loading}>
              {!state.loading && <Icon name="refresh" />} Sincronizar
            </Button>
          )}
        </div>
      </header>

      <div className="stack wallet__notices">
        {offline && state.error && (
          <Notice kind="warn" icon="wifiOff">
            <strong>No pudimos contactar al servidor de boletos.</strong> Te mostramos la copia guardada en este dispositivo, cifrada con AES-GCM. Sincroniza cuando vuelvas a tener conexión.
          </Notice>
        )}
        {!isAuthenticated && (
          <Notice>
            Estás viendo la copia local de {profile.nombre || profile.email}. <Link to="/login?next=/wallet">Inicia sesión</Link> para sincronizar.
          </Notice>
        )}
        {state.tampered > 0 && (
          <Notice kind="error" icon="shieldOff">
            {state.tampered === 1 ? 'Un registro local no pasó' : `${state.tampered} registros locales no pasaron`} la verificación AES-GCM y lo descartamos. Sincroniza para recuperar tus boletos del servidor.
          </Notice>
        )}
      </div>

      {state.loading && tickets.length === 0 ? (
        <div className="passes passes--loading" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="placeholder pass-placeholder" />
          ))}
        </div>
      ) : tickets.length === 0 ? (
        state.error && offline ? (
          <StateBlock kind="error" title="No pudimos cargar tus boletos" action={<Button variant="tinted" onClick={refresh}>Reintentar</Button>}>
            {errorMessage(state.error)}. Este dispositivo todavía no tiene una copia local; conéctate y vuelve a intentarlo.
          </StateBlock>
        ) : (
          <StateBlock icon="ticket" title="Todavía no tienes boletos" action={<Link className="btn btn--primary" to="/">Ver la cartelera</Link>}>
            Cuando completes una compra, tus boletos aparecerán aquí.
          </StateBlock>
        )
      ) : (
        <ul className="passes">
          {tickets.map((t, i) => (
            <PassCard key={t.ticket_id} t={t} index={i} total={tickets.length} verification={verifications[t.ticket_id]} />
          ))}
        </ul>
      )}
    </main>
  );
}
