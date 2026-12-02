/**
 * Checkout — RF-26 handshake ECDH · RF-27 orden cifrada AES-256-GCM · RF-28 total calculado en servidor ·
 * RF-29/30 PaymentIntent (Stripe o sandbox) · RF-31..33 webhook firmado → emisión de boletos.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { errorMessage } from '../api/client.js';
import { confirmarSimulado, crearIntento, crearOrden, getOrden, handshake } from '../api/payments.js';
import { sealOrder, startHandshake } from '../crypto/ecdh-aesgcm.js';
import { ellipsize } from '../crypto/encoding.js';
import { decodeJwtPayload } from '../crypto/jws.js';
import { Icon } from '../components/Icons.jsx';
import { useToast } from '../components/Toast.jsx';
import { Button, Digits, Notice, StateBlock } from '../components/ui.jsx';
import { useNow } from '../hooks/useNow.js';
import { clearCheckout, loadCheckout, lockExpiryMs, saveCheckout } from '../lib/checkout.js';
import { folio, formatCountdown, formatMoney, formatWhen, zoneLabel } from '../lib/format.js';

const TEST_CARDS = [
  { number: '4242424242424242', label: 'Se aprueba', tone: 'ok' },
  { number: '4000000000000002', label: 'Se rechaza', tone: 'bad' },
];

const groupCard = (digits) => digits.replace(/(\d{4})(?=\d)/g, '$1 ');

/* ---------- "Cómo se protege tu orden": secuencia ECDH → HKDF → AES-GCM ---------- */

function ProtectionSteps({ crypto, phase }) {
  const steps = [
    {
      key: 'ecdh',
      icon: 'key',
      algo: 'ECDH P-256',
      title: 'Acuerdo de llaves',
      text: 'Tu navegador y el servidor calculan el mismo secreto sin enviarlo nunca por la red.',
      rows: crypto.clientPub && [
        ['Tu llave pública', ellipsize(crypto.clientPub, 10, 6)],
        ['Llave del servidor', crypto.serverPub ? ellipsize(crypto.serverPub, 10, 6) : '…'],
      ],
    },
    {
      key: 'hkdf',
      icon: 'branch',
      algo: 'HKDF-SHA256',
      title: 'Derivación de la llave',
      text: 'Ese secreto se convierte en una llave AES de 256 bits que solo sirve para esta orden.',
      rows: crypto.salt && [
        ['salt', ellipsize(crypto.salt, 12, 6)],
        ['info', 'boletos-pagos-v1'],
      ],
    },
    {
      key: 'gcm',
      icon: 'lock',
      algo: 'AES-256-GCM',
      title: 'Cifrado autenticado',
      text: 'La orden viaja cifrada. Los datos asociados (AAD) la atan a este acuerdo y a tu usuario.',
      rows: crypto.iv && [
        ['IV', crypto.iv],
        ['AAD', ellipsize(crypto.aad, 10, 8)],
        ['Texto cifrado', `${crypto.ciphertextBytes} bytes, incluye la etiqueta de 16`],
      ],
    },
  ];
  const doneIdx = { review: -1, sealing: crypto.iv ? 2 : crypto.salt ? 1 : crypto.clientPub ? 0 : -1 }[phase] ?? 2;
  // Se abre sola cuando empieza el cifrado, para ver los valores llegar.
  const [open, setOpen] = useState(phase !== 'review');
  useEffect(() => {
    if (phase === 'sealing') setOpen(true);
  }, [phase]);
  return (
    <details className="fold protect" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Cómo se protege tu orden</summary>
      <div className="fold__body">
        <ol className="protect__steps">
          {steps.map((s, i) => (
            <li key={s.key} className={i <= doneIdx ? 'is-done' : ''}>
              <span className="protect__icon" aria-hidden="true">
                <Icon name={i <= doneIdx ? 'check' : s.icon} />
              </span>
              <div className="protect__body">
                <p className="protect__title">
                  <strong>{s.title}</strong> <span className="muted">con {s.algo}</span>
                  {i <= doneIdx && <span className="visually-hidden">, hecho</span>}
                </p>
                <p className="protect__text">{s.text}</p>
                {s.rows && (
                  <dl className="protect__kv">
                    {s.rows.map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd className="mono">{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </li>
          ))}
        </ol>
        <p className="protect__foot">
          Después, el servidor vuelve a calcular el total con los precios oficiales y el pago se confirma con un aviso firmado (webhook con HMAC-SHA256). Nada que cambies en el navegador modifica lo que pagas.
        </p>
      </div>
    </details>
  );
}

/* ---------- Formulario sandbox ---------- */

function SandboxForm({ total, onPay, busy }) {
  const [digits, setDigits] = useState('');
  const [exp, setExp] = useState('12/30');
  const [cvc, setCvc] = useState('123');
  const valid = digits.length === 16 && /^\d{2}\/\d{2}$/.test(exp) && /^\d{3,4}$/.test(cvc);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid) onPay(digits);
      }}
    >
      <fieldset className="test-cards">
        <legend className="test-cards__legend">
          <strong>Tarjetas de prueba</strong>
          <span>Modo de prueba: no se cobra nada. El servidor imita a Stripe y envía el mismo aviso firmado que en un pago real.</span>
        </legend>
        <div className="test-cards__list">
          {TEST_CARDS.map((c) => (
            <button type="button" key={c.number} className={`test-card ${digits === c.number ? 'is-active' : ''}`} aria-pressed={digits === c.number} onClick={() => setDigits(c.number)}>
              <span className="test-card__radio" aria-hidden="true" />
              <span className="test-card__body">
                <span className="test-card__num mono">{groupCard(c.number)}</span>
                <span className={`estado estado--${c.tone}`}>{c.label}</span>
              </span>
            </button>
          ))}
        </div>
      </fieldset>
      <div className="field">
        <label htmlFor="cc">Número de tarjeta</label>
        <input
          id="cc"
          className="input input--mono"
          inputMode="numeric"
          autoComplete="off"
          placeholder="4242 4242 4242 4242"
          value={groupCard(digits)}
          onChange={(e) => setDigits(e.target.value.replace(/\D/g, '').slice(0, 16))}
        />
      </div>
      <div className="form-row">
        <div className="field">
          <label htmlFor="exp">Vencimiento</label>
          <input id="exp" className="input input--mono" placeholder="MM/AA" value={exp} onChange={(e) => setExp(e.target.value.slice(0, 5))} />
        </div>
        <div className="field">
          <label htmlFor="cvc">CVC</label>
          <input id="cvc" className="input input--mono" inputMode="numeric" value={cvc} onChange={(e) => setCvc(e.target.value.replace(/\D/g, '').slice(0, 4))} />
        </div>
      </div>
      <Button variant="primary" size="lg" block disabled={!valid} loading={busy}>
        Pagar {formatMoney(total)}
      </Button>
    </form>
  );
}

/* ---------- Stripe Payment Element ---------- */

let stripeScript = null;
function loadStripeJs() {
  if (window.Stripe) return Promise.resolve(window.Stripe);
  if (!stripeScript) {
    stripeScript = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://js.stripe.com/v3/';
      s.async = true;
      s.onload = () => (window.Stripe ? resolve(window.Stripe) : reject(new Error('Stripe.js no se inicializó')));
      s.onerror = () => {
        stripeScript = null;
        reject(new Error('No se pudo cargar Stripe.js'));
      };
      document.head.appendChild(s);
    });
  }
  return stripeScript;
}

function StripeForm({ intent, total, onConfirmed }) {
  const mountRef = useRef(null);
  const ctx = useRef({});
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let element;
    let cancelled = false;
    loadStripeJs()
      .then((Stripe) => {
        if (cancelled) return;
        const stripe = Stripe(intent.publishable_key);
        const elements = stripe.elements({
          clientSecret: intent.client_secret,
          locale: 'es-419',
          appearance: {
            theme: 'stripe',
            variables: {
              colorPrimary: '#0071E3',
              colorBackground: '#FFFFFF',
              colorText: '#1D1D1F',
              colorTextSecondary: '#6E6E73',
              colorDanger: '#D70015',
              borderRadius: '12px',
              fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif',
            },
          },
        });
        element = elements.create('payment', { layout: 'tabs' });
        element.on('ready', () => setReady(true));
        element.mount(mountRef.current);
        ctx.current = { stripe, elements };
      })
      .catch((e) => setError(e.message));
    return () => {
      cancelled = true;
      element?.destroy();
    };
  }, [intent.client_secret, intent.publishable_key]);

  const pay = async (e) => {
    e.preventDefault();
    const { stripe, elements } = ctx.current;
    if (!stripe) return;
    setBusy(true);
    setError(null);
    const { error: err } = await stripe.confirmPayment({
      elements,
      redirect: 'if_required',
      confirmParams: { return_url: `${window.location.origin}/wallet` },
    });
    setBusy(false);
    if (err) setError(err.message || 'El pago no se completó. Revisa los datos de tu tarjeta y vuelve a intentarlo.');
    else onConfirmed();
  };

  return (
    <form className="form" onSubmit={pay}>
      <div ref={mountRef} className="stripe-mount" />
      {!ready && !error && (
        <div className="row muted">
          <span className="spinner" /> Cargando el formulario de Stripe…
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}
      <Button variant="primary" size="lg" block disabled={!ready} loading={busy}>
        Pagar {formatMoney(total)}
      </Button>
      <p className="pay__note">Los datos de tu tarjeta van directo a Stripe; nunca pasan por nuestros servidores.</p>
    </form>
  );
}

/* ---------- Página ---------- */

export default function Checkout() {
  const { user, session } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [checkout, setCheckout] = useState(() => loadCheckout());
  const [phase, setPhase] = useState(() => (checkout?.intent ? 'pay' : 'review')); // review | sealing | pay | confirming | done | failed
  const [crypto, setCrypto] = useState(() => checkout?.crypto || {});
  const [order, setOrder] = useState(() => checkout?.orden || null);
  const [intent, setIntent] = useState(() => checkout?.intent || null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [final, setFinal] = useState(null);
  const now = useNow(1000);

  const lock = checkout?.lock;
  const evento = order?.evento || checkout?.evento;
  const expMs = lockExpiryMs(lock);
  const secondsLeft = expMs ? Math.max(0, Math.round((expMs - now) / 1000)) : null;
  const lockExpired = phase === 'review' && secondsLeft === 0;

  const persist = (patch) => {
    const next = { ...loadCheckout(), ...patch };
    saveCheckout(next);
    setCheckout(next);
  };

  /** RF-26..30 en secuencia: handshake → K → orden cifrada → total del servidor → intento de pago. */
  const sealAndCreate = async () => {
    setError(null);
    setBusy(true);
    setPhase('sealing');
    try {
      const userId = user?.id || decodeJwtPayload(session?.access_token)?.sub;
      const { keyPair, clientPublicKey } = await startHandshake();
      setCrypto({ clientPub: clientPublicKey });
      const hs = await handshake(clientPublicKey);
      setCrypto((c) => ({ ...c, serverPub: hs.server_public_key, salt: hs.salt, handshakeId: hs.handshake_id }));
      const plain = {
        lock_token: lock.lock_token,
        email: user?.email,
        tipo_boleto: 'general',
        cantidad: (lock.asientos || []).length || lock.asiento_ids?.length || 1,
      };
      const sealed = await sealOrder({ keyPair, handshake: hs, userId, order: plain });
      const details = { clientPub: clientPublicKey, serverPub: hs.server_public_key, salt: hs.salt, handshakeId: hs.handshake_id, iv: sealed.iv, aad: sealed.details.aad, ciphertextBytes: sealed.details.ciphertextBytes };
      setCrypto(details);
      const o = await crearOrden({ handshake_id: hs.handshake_id, iv: sealed.iv, ciphertext: sealed.ciphertext });
      setOrder(o);
      const it = await crearIntento(o.orden_id);
      setIntent(it);
      persist({ orden: o, intent: it, crypto: details });
      setPhase('pay');
    } catch (err) {
      setPhase('review');
      setError(err.status === 409 || err.status === 400 ? `${errorMessage(err)}. Si tu apartado venció, vuelve a elegir asientos.` : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  /** Espera a que el webhook firmado cambie la orden a PAGADA o RECHAZADA (RF-31..33). */
  const pollOrder = useCallback(
    async (ordenId) => {
      setPhase('confirming');
      const started = Date.now();
      while (Date.now() - started < 90000) {
        try {
          const o = await getOrden(ordenId);
          if (o.estado === 'PAGADA' || o.estado === 'RECHAZADA') {
            // Tras PAGADA los boletos se emiten enseguida; se espera un momento a que aparezcan.
            if (o.estado === 'PAGADA' && !(o.boletos || []).length && Date.now() - started < 12000) {
              await new Promise((r) => setTimeout(r, 1200));
              continue;
            }
            setFinal(o);
            setPhase(o.estado === 'PAGADA' ? 'done' : 'failed');
            clearCheckout();
            return;
          }
        } catch (err) {
          if (err.status && err.status !== 404 && err.status < 500) {
            setError(errorMessage(err));
            setPhase('pay');
            return;
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      setError('El pago está tardando más de lo normal. Revisa Mis boletos en unos minutos antes de volver a pagar.');
      setPhase('pay');
    },
    [],
  );

  const paySandbox = async (numero) => {
    setBusy(true);
    setError(null);
    try {
      await confirmarSimulado(order.orden_id, numero);
      await pollOrder(order.orden_id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // Al volver a esta página con una orden en curso, revisa si ya se resolvió.
  useEffect(() => {
    if (order?.orden_id && phase === 'pay') {
      getOrden(order.orden_id)
        .then((o) => {
          if (o.estado === 'PAGADA' || o.estado === 'RECHAZADA') {
            setFinal(o);
            setPhase(o.estado === 'PAGADA' ? 'done' : 'failed');
            clearCheckout();
          }
        })
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (phase !== 'done') return undefined;
    toast.ok('Pago confirmado. Tus boletos ya están en Mis boletos.');
    const t = setTimeout(() => navigate('/wallet'), 4000);
    return () => clearTimeout(t);
  }, [phase, navigate, toast]);

  if (!checkout && phase !== 'done' && phase !== 'failed') {
    return (
      <main className="page page--narrow">
        <StateBlock icon="seat" title="No tienes asientos apartados" action={<Link className="btn btn--primary" to="/">Ir a la cartelera</Link>}>
          Elige una función, toca tus asientos en el mapa y apártalos para poder pagar.
        </StateBlock>
      </main>
    );
  }

  const seats = order?.asientos || lock?.asientos || [];
  const total = order?.total_centavos ?? lock?.total_centavos;
  const n = (final?.boletos || []).length || seats.length;
  const showTimer = secondsLeft != null && phase !== 'done' && phase !== 'failed';

  return (
    <main className="page checkout">
      <header className="page-head checkout__head">
        <div className="page-head__text">
          <h1>Pagar tus boletos</h1>
          {showTimer && (
            <p className={`lock-timer ${secondsLeft < 60 ? 'is-low' : ''}`} aria-label={`Tus asientos siguen apartados ${formatCountdown(secondsLeft)}`}>
              Tus asientos siguen apartados <Digits value={formatCountdown(secondsLeft)} />
            </p>
          )}
        </div>
      </header>

      <div className="checkout__grid">
        <div className="checkout__left">
          {/* Resumen, al estilo de una hoja de pago */}
          <section className="summary" aria-labelledby="summary-title">
            <div className="summary__event">
              <h2 id="summary-title" className="summary__name">
                {evento?.nombre}
              </h2>
              <p>{formatWhen(evento?.fecha, evento?.hora_inicio, evento?.hora_fin)}</p>
              <p className="muted">Auditorio de ESCOM-IPN</p>
            </div>
            <table className="summary__items">
              <caption className="visually-hidden">Asientos de tu orden</caption>
              <thead className="visually-hidden">
                <tr>
                  <th scope="col">Asiento</th>
                  <th scope="col">Precio</th>
                </tr>
              </thead>
              <tbody>
                {seats.map((a) => (
                  <tr key={a.id || `${a.fila}-${a.numero}`}>
                    <td>
                      {zoneLabel(a.zona)}, fila {a.fila}, asiento {a.numero}
                    </td>
                    <td className="num-cell num">{formatMoney(a.precio_centavos)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="summary__total">
              <p className="summary__total-label">
                Total
                <span className="summary__by">{order ? 'Calculado por el servidor' : 'Según tu apartado; el servidor lo confirma al crear la orden'}</span>
              </p>
              <p className="summary__amount num">{formatMoney(total)}</p>
            </div>
            {order?.orden_id && (
              <p className="summary__folio">
                Orden <span className="mono">{folio(order.orden_id)}</span>
              </p>
            )}
            {order && lock?.total_centavos != null && order.total_centavos !== lock.total_centavos && (
              <Notice kind="warn">El servidor recalculó el total con las tarifas vigentes: {formatMoney(order.total_centavos)}.</Notice>
            )}
          </section>

          <ProtectionSteps crypto={crypto} phase={phase} />
        </div>

        {/* Paso actual */}
        <section className="pay" aria-live="polite" aria-labelledby="pay-title">
          {phase === 'review' || phase === 'sealing' ? (
            <div className="stack">
              <div className="pay__head">
                <p className="pay__step">Paso 1 de 2</p>
                <h2 id="pay-title" className="pay__title">
                  Confirma tu orden
                </h2>
                <p className="muted">Tu navegador cifra la orden antes de enviarla. El servidor responde con el total oficial.</p>
              </div>
              {lockExpired ? (
                <Notice kind="error">
                  Tu apartado expiró y los asientos se liberaron. <Link to={evento?.id ? `/eventos/${evento.id}` : '/'}>Vuelve a elegirlos en el mapa</Link>.
                </Notice>
              ) : (
                <Button variant="primary" size="lg" block loading={busy} onClick={sealAndCreate}>
                  Cifrar y crear orden
                </Button>
              )}
            </div>
          ) : phase === 'pay' ? (
            <div className="stack">
              <div className="pay__head">
                <p className="pay__step">Paso 2 de 2</p>
                <h2 id="pay-title" className="pay__title">
                  Paga tu orden
                </h2>
                <p className="muted">{intent?.modo === 'stripe' ? 'Pago con tarjeta procesado por Stripe.' : 'Pago de prueba: usa una de las tarjetas de abajo.'}</p>
              </div>
              {intent?.modo === 'stripe' ? (
                <StripeForm intent={intent} total={total} onConfirmed={() => pollOrder(order.orden_id)} />
              ) : (
                <SandboxForm total={total} onPay={paySandbox} busy={busy} />
              )}
            </div>
          ) : phase === 'confirming' ? (
            <div className="pay__result">
              <span className="spinner spinner--lg" />
              <h2 id="pay-title" className="pay__title">
                Confirmando tu pago…
              </h2>
              <p className="muted">Esperamos el aviso firmado del procesador y la emisión de tus boletos. Tarda unos segundos; no cierres esta página.</p>
            </div>
          ) : phase === 'done' ? (
            <div className="pay__result pay__result--ok">
              <ResultMark ok />
              <h2 id="pay-title" className="pay__title">
                Pago confirmado
              </h2>
              <p className="muted">
                {n === 1 ? 'Tu boleto firmado ya está' : `Tus ${n} boletos firmados ya están`} en Mis boletos. Te llevamos ahí en unos segundos.
              </p>
              <Button variant="primary" size="lg" onClick={() => navigate('/wallet')}>
                Ver mis boletos
              </Button>
            </div>
          ) : (
            <div className="pay__result pay__result--fail">
              <ResultMark />
              <h2 id="pay-title" className="pay__title">
                Pago rechazado
              </h2>
              <p className="muted">El banco rechazó el cargo y liberamos tus asientos. Elígelos de nuevo y prueba con otra tarjeta.</p>
              <Link className="btn btn--tinted" to={evento?.id ? `/eventos/${evento.id}` : '/'}>
                Volver al mapa
              </Link>
            </div>
          )}
          {error && <Notice kind="error">{error}</Notice>}
        </section>
      </div>
    </main>
  );
}

/** Marca de resultado: círculo con palomita que se dibuja (o una equis). */
function ResultMark({ ok }) {
  return (
    <svg className={`result-mark ${ok ? 'result-mark--ok' : 'result-mark--bad'}`} viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="30" />
      {ok ? <path d="M19 33.5l8.5 8.5L45.5 23" /> : <path d="M22 22l20 20M42 22 22 42" />}
    </svg>
  );
}
