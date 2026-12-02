/** Explicación visual del flujo criptográfico completo (CONTRATOS §9), pensada para la presentación. */
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';

const STEPS = [
  {
    mod: 'M1',
    modName: 'Identidad',
    title: 'Te identificas',
    lead: 'Tu contraseña nunca se guarda tal cual.',
    text: 'Tu contraseña se guarda como hash Argon2id. Al entrar recibes un JWT firmado con ES256 que dura 15 minutos y un refresh token que cambia en cada uso.',
    algos: ['Argon2id', 'JWT ES256', 'refresh rotativo'],
    stops: 'Robo de base de datos, fuerza bruta y sesiones robadas: si un refresh viejo se reutiliza, se revoca toda la familia.',
    rf: 'RF-01 a RF-09',
  },
  {
    mod: 'M2',
    modName: 'Cartelera y asientos',
    title: 'Eliges y apartas asientos',
    lead: 'Cada cambio del mapa llega firmado para tu conexión.',
    text: 'El mapa llega por WebSocket. Cada actualización trae un HMAC calculado con una llave derivada solo para tu conexión; el navegador lo verifica antes de pintarla. Al apartar recibes un lock_token firmado.',
    algos: ['HKDF-SHA256', 'HMAC-SHA256', 'Redis SET NX'],
    stops: 'Mapas falsificados en tránsito y dobles ventas: el bloqueo es atómico (todos o ninguno) y expira solo.',
    rf: 'RF-41 a RF-48',
  },
  {
    mod: 'M3',
    modName: 'Pagos',
    title: 'Pagas con un canal cifrado',
    lead: 'Tu orden viaja cifrada y el precio lo pone el servidor.',
    text: 'Tu navegador y el servidor acuerdan una llave con ECDH sin enviarla, la derivan con HKDF y cifran la orden con AES-256-GCM. El servidor recalcula el total y el pago se confirma con un webhook firmado.',
    algos: ['ECDH P-256', 'HKDF-SHA256', 'AES-256-GCM', 'Webhook HMAC'],
    stops: 'Manipulación del precio desde el navegador, reenvío de órdenes y webhooks falsos o repetidos.',
    rf: 'RF-26 a RF-33',
  },
  {
    mod: 'M4',
    modName: 'Emisión',
    title: 'Se emite tu boleto firmado',
    lead: 'Cambiar un solo byte del boleto rompe su firma.',
    text: 'Solo si el pago está confirmado, el emisor arma el boleto en JSON canónico y lo firma como JWS ES256 con una llave certificada por nuestra PKI. Un asiento solo puede tener un boleto.',
    algos: ['JWS ES256', 'SHA-256', 'certificado X.509 de firma'],
    stops: 'Boletos inventados o duplicados: cambiar un solo byte invalida la firma.',
    rf: 'RF-49 a RF-56',
  },
  {
    mod: 'M5',
    modName: 'Wallet',
    title: 'Lo guardas en tu wallet',
    lead: 'Tu código cambia cada 15 segundos, aun sin conexión.',
    text: 'Se guarda cifrado en tu navegador con una llave AES no exportable. La firma se verifica sin conexión y el QR añade un sello HMAC que cambia cada 15 segundos.',
    algos: ['AES-GCM local', 'ES256 sin conexión', 'HMAC cada 15 s'],
    stops: 'Capturas de pantalla y reenvíos: un QR copiado deja de servir en menos de 30 segundos.',
    rf: 'RF-19 a RF-25',
  },
  {
    mod: 'M6',
    modName: 'Acceso',
    title: 'Entras al evento',
    lead: 'La puerta lo comprueba todo y anota cada intento.',
    text: 'El escáner tiene su propio certificado y firma cada lectura. El servidor revisa la firma del boleto, el sello del QR y que no haya entrado antes; cada intento queda en una bitácora encadenada.',
    algos: ['ECDSA', 'CRL', 'cadena de hashes con HMAC'],
    stops: 'Escáneres piratas, boletos clonados, reingresos y alteración del registro de accesos.',
    rf: 'RF-34 a RF-40',
  },
];

const QR_PARTS = [
  { key: 'B1', label: 'Versión', sample: 'B1', text: 'Formato del contenido. Permite cambiarlo en el futuro sin ambigüedad.' },
  { key: 'jws', label: 'Boleto JWS', sample: 'eyJhbGciOiJFUzI1NiIs…ZmQ.Mz…Ag', text: 'El boleto firmado por el emisor con ES256: evento, asiento, titular y vigencia.' },
  { key: 'sid', label: 'session_id', sample: 'q7Z1…Hw', text: 'Identifica la sesión de QR del teléfono. Con ella la puerta re-deriva la llave sin preguntar a la wallet.' },
  { key: 'exp', label: 'exp', sample: '1765281600', text: 'Hasta cuándo vale esa sesión (12 h). Entra en la derivación de la llave.' },
  { key: 'w', label: 'Ventana w', sample: '117685440', text: 'floor(tiempo / 15). Cambia cada 15 segundos.' },
  { key: 'mac', label: 'Sello MAC', sample: 'p3K9…x0', text: 'HMAC-SHA256(SK_session, ticket_id | w). Sin la llave de sesión nadie puede generar el de la siguiente ventana.' },
];

const VERDICTS = [
  { tone: 'ok', sym: 'check', title: 'Válido', text: 'Firma, sello y ventana correctos, y es el primer ingreso.' },
  { tone: 'replay', sym: 'exclamation', title: 'Replay', text: 'El sello es auténtico pero viejo: alguien reusó una captura.' },
  { tone: 'fake', sym: 'xmark', title: 'Falso', text: 'La firma del boleto o el sello MAC no son válidos, o es de otra función.' },
  { tone: 'dup', sym: 'nosign', title: 'Ya ingresó', text: 'Boleto legítimo que ya se usó: no hay segunda entrada.' },
];

const PKI = [
  ['services', 'mTLS entre servicios', 'serverAuth, clientAuth'],
  ['devices', 'Escáneres de acceso', 'clientAuth, 2 años'],
  ['signing', 'Firma de boletos', 'codeSigning, nonRepudiation'],
];

const listJoin = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`);

function Sym({ kind }) {
  return (
    <svg viewBox="0 0 120 120" className="vsym" aria-hidden="true">
      <circle cx="60" cy="60" r="52" />
      {kind === 'check' && <path d="M36 62l16 16 33-35" />}
      {kind === 'xmark' && <path d="M41 41l38 38M79 41 41 79" />}
      {kind === 'exclamation' && (
        <>
          <path d="M60 32v34" />
          <circle className="vsym__dot" cx="60" cy="84" r="5" />
        </>
      )}
      {kind === 'nosign' && <path d="M23.2 23.2l73.6 73.6" />}
    </svg>
  );
}

/** El arco de luz del escenario, el mismo motivo del mapa de asientos. */
function HeroLight() {
  const uid = useId().replace(/:/g, '');
  return (
    <svg className="how-hero__light" viewBox="0 0 1000 260" preserveAspectRatio="xMidYMin slice" aria-hidden="true">
      <defs>
        <linearGradient id={`hl-${uid}`} x1="80" x2="920" y1="0" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#7cb8ff" stopOpacity="0" />
          <stop offset="0.25" stopColor="#a9d1ff" stopOpacity="0.8" />
          <stop offset="0.5" stopColor="#ffffff" />
          <stop offset="0.75" stopColor="#a9d1ff" stopOpacity="0.8" />
          <stop offset="1" stopColor="#7cb8ff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`hs-${uid}`} cx="500" cy="70" r="520" gradientUnits="userSpaceOnUse" gradientTransform="translate(0 46) scale(1 0.42)">
          <stop offset="0" stopColor="#8cbcff" stopOpacity="0.34" />
          <stop offset="0.5" stopColor="#5e5ce6" stopOpacity="0.08" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </radialGradient>
        <filter id={`hb-${uid}`} x="-10%" y="-200%" width="120%" height="500%">
          <feGaussianBlur stdDeviation="14" />
        </filter>
      </defs>
      <rect x="0" y="40" width="1000" height="220" fill={`url(#hs-${uid})`} />
      <path d="M80 40 Q500 150 920 40" fill="none" stroke={`url(#hl-${uid})`} strokeWidth="22" filter={`url(#hb-${uid})`} opacity="0.7" />
      <path d="M80 40 Q500 150 920 40" fill="none" stroke={`url(#hl-${uid})`} strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export default function ComoFunciona() {
  const [part, setPart] = useState('mac');
  const active = QR_PARTS.find((p) => p.key === part);
  return (
    <main className="how">
      <section className="how-hero">
        <HeroLight />
        <div className="how-hero__inner">
          <h1 className="how-hero__title">Cómo funciona</h1>
          <p className="how-hero__lead">Del registro a la puerta, cada parte del sistema comprueba con criptografía lo que recibe. Este es el recorrido de un boleto, en seis pasos.</p>
        </div>
      </section>

      <ol className="how-steps" aria-label="El recorrido de un boleto">
        {STEPS.map((s, i) => (
          <li key={s.mod} className={`how-step ${i % 2 === 0 ? 'theme-light how-step--light' : 'how-step--dark'}`}>
            <div className="how-step__inner">
              <p className="how-step__label">
                <span className="how-step__num" aria-hidden="true">
                  {i + 1}
                </span>
                <span>
                  <span className="visually-hidden">Paso {i + 1}: </span>
                  {s.title}
                </span>
              </p>
              <h2 className="how-step__lead">{s.lead}</h2>
              <p className="how-step__text">{s.text}</p>
              <dl className="how-step__facts">
                <div>
                  <dt>Usa</dt>
                  <dd>{listJoin(s.algos)}</dd>
                </div>
                <div>
                  <dt>Evita</dt>
                  <dd>{s.stops}</dd>
                </div>
                <div>
                  <dt>Módulo</dt>
                  <dd>
                    {s.modName} ({s.mod}), requisitos {s.rf}
                  </dd>
                </div>
              </dl>
            </div>
          </li>
        ))}
      </ol>

      <section className="how-band theme-light" aria-labelledby="qr-title">
        <div className="how-band__inner">
          <h2 id="qr-title" className="how-band__title">
            Lo que lleva el código que muestras en la puerta
          </h2>
          <p className="how-band__lead">Toca cada parte del contenido del QR para ver qué hace.</p>
          <div className="qr-anatomy">
            <div className="qr-anatomy__string mono" role="tablist" aria-label="Partes del QR">
              {QR_PARTS.map((p, i) => (
                <span key={p.key} className="qr-anatomy__piece">
                  <button role="tab" aria-selected={part === p.key} className="seg" onClick={() => setPart(p.key)}>
                    {p.sample}
                  </button>
                  {i < QR_PARTS.length - 1 && <span className="qr-anatomy__sep">~</span>}
                </span>
              ))}
            </div>
            <div className="qr-anatomy__detail" role="tabpanel" key={part}>
              <p className="qr-anatomy__label">{active.label}</p>
              <p>{active.text}</p>
            </div>
          </div>
        </div>
      </section>

      <section className="how-two theme-light">
        <div className="how-two__inner">
          <section aria-labelledby="pki-title" className="how-col">
            <h2 id="pki-title" className="how-col__title">
              Una raíz, tres intermedias
            </h2>
            <p className="how-col__lead">La raíz solo firma intermedias. Cada intermedia emite un tipo de certificado y publica su propia lista de revocación.</p>
            <div className="pki">
              <p className="pki__root">
                <strong>Boletos Root CA</strong>
                <span>ECDSA P-256, 10 años, pathLen 1</span>
              </p>
              <ul className="pki__children">
                {PKI.map(([n, d, e]) => (
                  <li key={n}>
                    <strong className="mono">{n}</strong>
                    <span>{d}</span>
                    <span className="muted">{e}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section aria-labelledby="verdicts-title" className="how-col">
            <h2 id="verdicts-title" className="how-col__title">
              Cuatro respuestas posibles
            </h2>
            <p className="how-col__lead">El escáner muestra el veredicto a pantalla completa y cada intento queda encadenado en la bitácora.</p>
            <ul className="verdict-legend">
              {VERDICTS.map((v) => (
                <li key={v.title}>
                  <span className={`verdict-legend__sym vtone--${v.tone}`}>
                    <Sym kind={v.sym} />
                  </span>
                  <strong>{v.title}</strong>
                  <span>{v.text}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </section>

      <section className="how-cta">
        <h2 className="how-cta__title">Pruébalo en vivo</h2>
        <p className="how-cta__lead">Aparta un asiento y abre las herramientas de red del navegador: verás la orden viajar cifrada.</p>
        <Link to="/" className="btn btn--primary btn--lg">
          Ir a la cartelera
        </Link>
      </section>
    </main>
  );
}
