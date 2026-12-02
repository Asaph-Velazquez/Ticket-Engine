/**
 * Escáner de acceso — RF-34 petición firmada por el dispositivo (X-Device-*) + Bearer de staff,
 * RF-35 Falso, RF-36 Replay, RF-37 Ya ingresó, RF-38 Válido.
 * Entradas: cámara con jsQR, lector externo (USB/Bluetooth en modo teclado) y pegado manual.
 */
import jsQR from 'jsqr';
import { useCallback, useEffect, useRef, useState } from 'react';
import { probarDispositivo, validarAcceso } from '../../api/access.js';
import { listEventos } from '../../api/catalog.js';
import { asList, errorMessage } from '../../api/client.js';
import { ellipsize } from '../../crypto/encoding.js';
import { parseQrContent } from '../../crypto/qr.js';
import { deleteDevice, loadDevice } from '../../crypto/storage.js';
import { Icon } from '../../components/Icons.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Button, Notice, StateBlock } from '../../components/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { formatShortDate, formatTime, zoneLabel } from '../../lib/format.js';
import Enrolamiento from './Enrolamiento.jsx';

const VERDICT_MS = 3000;
const EVENT_KEY = 'boletos.scanner.evento';

const VERDICTS = {
  Válido: { tone: 'ok', mark: 'ok', symbol: 'check', title: 'Válido', sub: 'Adelante. Es su primer ingreso.' },
  Replay: { tone: 'replay', mark: 'warn', symbol: 'exclamation', title: 'Replay', sub: 'Es una copia vieja del código. Pide que abran el boleto en su teléfono y vuelve a escanear.' },
  Falso: { tone: 'fake', mark: 'bad', symbol: 'xmark', title: 'Falso', sub: 'La firma o el sello no son válidos. No permitas la entrada.' },
  'Ya ingresó': { tone: 'dup', mark: 'bad', symbol: 'nosign', title: 'Ya ingresó', sub: 'Este boleto ya se usó para entrar. No permitas un segundo ingreso.' },
};

/** Símbolos del veredicto: círculo con palomita, signo de admiración, equis o "prohibido" (dibujados en SVG). */
function VerdictSymbol({ kind, className = '' }) {
  return (
    <svg viewBox="0 0 120 120" className={`vsym vsym--${kind} ${className}`} aria-hidden="true">
      <circle className="vsym__ring" cx="60" cy="60" r="52" />
      {kind === 'check' && <path className="vsym__mark" d="M36 62l16 16 33-35" />}
      {kind === 'xmark' && <path className="vsym__mark" d="M41 41l38 38M79 41 41 79" />}
      {kind === 'exclamation' && (
        <>
          <path className="vsym__mark" d="M60 32v34" />
          <circle className="vsym__dot" cx="60" cy="84" r="5" />
        </>
      )}
      {kind === 'nosign' && <path className="vsym__mark" d="M23.2 23.2l73.6 73.6" />}
    </svg>
  );
}

function normalizeVerdict(v) {
  const s = String(v || '').toLowerCase();
  if (s.startsWith('v')) return 'Válido';
  if (s.startsWith('r')) return 'Replay';
  if (s.startsWith('y')) return 'Ya ingresó';
  return 'Falso';
}

/* ---------- Retroalimentación sonora y háptica ---------- */
let audioCtx = null;
function feedback(ok) {
  try {
    navigator.vibrate?.(ok ? 70 : [180, 80, 180]);
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const tones = ok ? [880, 1320] : [220, 180];
    tones.forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = ok ? 'sine' : 'square';
      o.frequency.value = f;
      const t = audioCtx.currentTime + i * 0.12;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
      o.connect(g).connect(audioCtx.destination);
      o.start(t);
      o.stop(t + 0.12);
    });
  } catch {
    /* sin audio */
  }
}

/* ---------- Veredicto a pantalla completa ---------- */
function VerdictOverlay({ result, onClose }) {
  const key = normalizeVerdict(result.veredicto);
  const v = VERDICTS[key];
  const b = result.boleto;
  useEffect(() => {
    const t = setTimeout(onClose, VERDICT_MS);
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);
  const evento = b && (typeof b.evento === 'string' ? b.evento : b.evento?.nombre);
  return (
    <div className={`verdict verdict--${v.tone}`} role="alertdialog" aria-live="assertive" aria-label={`Veredicto: ${v.title}`} onClick={onClose}>
      <div className="verdict__inner">
        <VerdictSymbol kind={v.symbol} className="verdict__symbol" />
        <h2 className="verdict__title">{v.title}</h2>
        <p className="verdict__sub">{v.sub}</p>
        {result.motivo && <p className="verdict__motivo">{result.motivo}</p>}
        {b && (
          <div className="verdict__seat">
            {evento && <p className="verdict__event">{evento}</p>}
            <dl className="verdict__facts">
              <div>
                <dt>Zona</dt>
                <dd>{zoneLabel(b.zona)}</dd>
              </div>
              <div>
                <dt>Fila</dt>
                <dd>{b.fila}</dd>
              </div>
              <div>
                <dt>Asiento</dt>
                <dd>{b.numero}</dd>
              </div>
            </dl>
            {b.ticket_id && <p className="verdict__id mono">{ellipsize(b.ticket_id, 8, 4)}</p>}
          </div>
        )}
        <p className="verdict__close">Toca la pantalla para seguir</p>
      </div>
      <div className="verdict__timer" style={{ animationDuration: `${VERDICT_MS}ms` }} />
    </div>
  );
}

/* ---------- Cámara + jsQR ---------- */
function useQrCamera({ enabled, onCode }) {
  const videoRef = useRef(null);
  const [state, setState] = useState('idle'); // idle | starting | running | denied | unsupported | error
  const [errorMsg, setErrorMsg] = useState('');
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;

  useEffect(() => {
    if (!enabled) return undefined;
    if (!navigator.mediaDevices?.getUserMedia) {
      setState('unsupported');
      return undefined;
    }
    let stream;
    let raf;
    let stopped = false;
    let last = 0;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    setState('starting');
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
      .then(async (s) => {
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const video = videoRef.current;
        video.srcObject = s;
        video.setAttribute('playsinline', 'true');
        await video.play().catch(() => {});
        setState('running');
        const loop = (t) => {
          if (stopped) return;
          raf = requestAnimationFrame(loop);
          if (t - last < 110 || video.readyState < 2) return; // ~9 fps de decodificación basta
          last = t;
          const scale = Math.min(1, 960 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
          if (code?.data) onCodeRef.current(code.data);
        };
        raf = requestAnimationFrame(loop);
      })
      .catch((e) => {
        if (stopped) return;
        setState(e?.name === 'NotAllowedError' ? 'denied' : 'error');
        setErrorMsg(e?.message || '');
      });
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [enabled]);

  return { videoRef, state, errorMsg };
}

/* ---------- Página ---------- */
export default function Escaner() {
  const [device, setDevice] = useState(undefined);
  useEffect(() => {
    loadDevice()
      .then((d) => setDevice(d || null))
      .catch(() => setDevice(null));
  }, []);

  if (device === undefined) {
    return (
      <main className="page page--narrow">
        <StateBlock kind="loading" title="Cargando la identidad de este dispositivo…" />
      </main>
    );
  }
  if (!device) return <Enrolamiento onEnrolled={setDevice} />;
  return <Scanner device={device} onForget={() => setDevice(null)} />;
}

function Scanner({ device, onForget }) {
  const toast = useToast();
  const eventos = useAsync(() => listEventos(), []);
  const list = asList(eventos.data, 'eventos');
  const [eventoId, setEventoId] = useState(() => {
    try {
      return localStorage.getItem(EVENT_KEY) || '';
    } catch {
      return '';
    }
  });
  const [camera, setCamera] = useState(false);
  const [manualText, setManualText] = useState('');
  const [verdict, setVerdict] = useState(null);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState([]);
  const [deviceError, setDeviceError] = useState(null);
  const [readerFocused, setReaderFocused] = useState(false);
  const lastScan = useRef({ content: '', at: 0 });
  const busyRef = useRef(false);
  const verdictRef = useRef(null);
  verdictRef.current = verdict;
  const readerRef = useRef(null);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;

  useEffect(() => {
    if (!eventoId && list.length === 1) setEventoId(String(list[0].id));
  }, [list, eventoId]);
  useEffect(() => {
    try {
      if (eventoId) localStorage.setItem(EVENT_KEY, eventoId);
    } catch {
      /* nada */
    }
  }, [eventoId]);

  const submit = useCallback(
    async (content) => {
      const qr = String(content || '').trim();
      if (!qr || busyRef.current || verdictRef.current) return;
      const t = Date.now();
      if (lastScan.current.content === qr && t - lastScan.current.at < 10000) return; // la cámara lee el mismo QR muchas veces por segundo
      lastScan.current = { content: qr, at: t };
      if (!eventoId) {
        toast.warn('Elige primero la función que estás validando.');
        return;
      }
      busyRef.current = true;
      setBusy(true);
      try {
        const r = await validarAcceso(device, { qr, eventoId });
        const key = normalizeVerdict(r.veredicto);
        feedback(key === 'Válido');
        setVerdict(r);
        setDeviceError(null);
        setHistory((h) => [{ at: Date.now(), veredicto: key, motivo: r.motivo, boleto: r.boleto }, ...h].slice(0, 12));
      } catch (err) {
        feedback(false);
        if (err.status === 401 || err.status === 403) {
          setDeviceError(errorMessage(err));
        } else toast.error(errorMessage(err));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [device, eventoId, toast],
  );

  const { videoRef, state: camState, errorMsg } = useQrCamera({ enabled: camera, onCode: submit });
  const closeVerdict = useCallback(() => setVerdict(null), []);

  /* ---------- RF-34: lector externo (USB/Bluetooth en modo teclado) ----------
     El lector "teclea" todo el contenido y termina con Enter. Mientras la cámara está apagada el campo
     conserva el foco; si alguien teclea con el foco en otra parte (un botón, el fondo), la primera tecla
     regresa el foco al campo para que la lectura no se pierda. */
  const focusReader = useCallback(() => {
    const el = readerRef.current;
    if (!el || cameraRef.current) return;
    const a = document.activeElement;
    // No quitarle el foco a otro control (incluye botones: así se puede navegar con Tab).
    if (a && a !== document.body && a !== el && a.closest('input, select, textarea, button, summary, a[href], [contenteditable="true"]')) return;
    el.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    focusReader();
  }, [camera, verdict, focusReader]);

  useEffect(() => {
    const onKey = (e) => {
      const el = readerRef.current;
      // Solo caracteres imprimibles; la barra espaciadora sigue activando botones (un código B1 nunca empieza con espacio).
      if (!el || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || e.key === ' ') return;
      const a = document.activeElement;
      if (a === el || (a && a.closest('input, select, textarea, [contenteditable="true"]'))) return;
      el.focus({ preventScroll: true }); // el carácter cae ya en el campo
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const onReaderKey = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const content = e.currentTarget.value.replace(/\s+/g, '');
    e.currentTarget.value = '';
    if (!content) return;
    // Una lectura nueva reemplaza el veredicto que siga en pantalla.
    if (verdictRef.current) {
      verdictRef.current = null;
      setVerdict(null);
    }
    lastScan.current = { content: '', at: 0 };
    submit(content);
  };

  const testDevice = async () => {
    try {
      const r = await probarDispositivo(device);
      if (r?.valido === false) toast.error('El servicio de acceso reconoce el certificado, pero ya no es válido. Olvida este dispositivo y enrólalo de nuevo.');
      else toast.ok(`El servicio de acceso aceptó la firma de este dispositivo (${ellipsize(r?.device_id || device.device_id, 8, 4)}).`);
      setDeviceError(null);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const forget = async () => {
    if (!window.confirm('¿Borrar el certificado y la llave de este dispositivo? Tendrás que enrolarlo de nuevo con un código.')) return;
    await deleteDevice().catch(() => {});
    onForget();
  };

  const parsed = parseQrContent(manualText);

  return (
    <main className="page page--wide scanner-page">
      <header className="page-head scanner-head">
        <div className="page-head__text">
          <h1>Control de acceso</h1>
          <p className="scanner-device">
            <Icon name="shield" />
            {device.device_name}, certificado activo
          </p>
        </div>
        <div className="scanner-controls field">
          <label htmlFor="evento">Función que validas</label>
          <select
            id="evento"
            className="select"
            value={eventoId}
            onChange={(e) => {
              setEventoId(e.target.value);
              // Tras elegir la función, el foco vuelve al lector (si no, la lectura "teclearía" en la lista).
              if (!cameraRef.current) requestAnimationFrame(() => readerRef.current?.focus({ preventScroll: true }));
            }}
          >
            <option value="">{eventos.loading ? 'Cargando funciones…' : list.length ? 'Elige la función' : 'No hay funciones publicadas'}</option>
            {list.map((e) => (
              <option key={e.id} value={e.id}>
                {e.nombre}, {formatShortDate(e.fecha)}
              </option>
            ))}
          </select>
        </div>
      </header>

      {deviceError && (
        <div className="scanner-notice">
          <Notice kind="error" icon="shieldOff">
            <strong>El servicio de acceso rechazó la petición:</strong> {deviceError}. Si revocaron el certificado, olvida este dispositivo y enrólalo de nuevo.
          </Notice>
        </div>
      )}
      {eventos.error && !list.length && (
        <div className="scanner-notice">
          <Notice kind="warn">No pudimos cargar las funciones: {errorMessage(eventos.error)}. Recarga la página para intentarlo de nuevo.</Notice>
        </div>
      )}

      <div className="scanner-grid">
        <section className="viewfinder" aria-label="Cámara">
          <video ref={videoRef} muted playsInline className={camState === 'running' ? 'is-on' : ''} />
          <div className="viewfinder__frame" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
          {camState !== 'running' && (
            <div className="viewfinder__idle">
              {camState === 'starting' ? (
                <>
                  <span className="spinner spinner--lg" /> <p>Abriendo la cámara…</p>
                </>
              ) : camState === 'denied' ? (
                <p>El navegador bloqueó la cámara. Permite el acceso en la configuración del sitio o usa el lector externo.</p>
              ) : camState === 'unsupported' ? (
                <p>La cámara solo funciona con HTTPS o desde localhost. Usa el lector externo o pega el código.</p>
              ) : camState === 'error' ? (
                <p>No se pudo abrir la cámara{errorMsg ? `: ${errorMsg}` : ''}. Usa el lector externo o pega el código.</p>
              ) : (
                <>
                  <Icon name="scan" className="viewfinder__icon" />
                  <p>Apunta la cámara al QR del boleto. Cada lectura se valida sola.</p>
                </>
              )}
              {camState !== 'starting' && camState !== 'unsupported' && (
                <Button variant="primary" onClick={() => setCamera(true)} disabled={camera && camState === 'starting'}>
                  Activar cámara
                </Button>
              )}
            </div>
          )}
          {busy && (
            <div className="viewfinder__busy">
              <span className="spinner" /> Validando…
            </div>
          )}
          {camState === 'running' && (
            <button className="viewfinder__stop" onClick={() => setCamera(false)}>
              Apagar cámara
            </button>
          )}
        </section>

        <div className="scanner-side">
          <section className={`reader ${readerFocused ? 'is-ready' : ''}`}>
            <div className="reader__head">
              <Icon name="keyboard" />
              <label htmlFor="lector" className="reader__label">
                Lector externo
              </label>
              <span className="reader__status">{readerFocused ? 'Listo' : 'En espera'}</span>
            </div>
            <input
              id="lector"
              ref={readerRef}
              className="input input--mono reader__input"
              type="text"
              inputMode="none"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="go"
              placeholder="Esperando lectura…"
              aria-describedby="lector-hint"
              onKeyDown={onReaderKey}
              onFocus={() => setReaderFocused(true)}
              onBlur={() => {
                setReaderFocused(false);
                setTimeout(focusReader, 0);
              }}
            />
            <p id="lector-hint" className="reader__hint">
              {readerFocused ? 'Escanea con un lector USB o Bluetooth; cada lectura se valida al instante.' : camera ? 'La cámara está activa. Toca aquí para usar un lector USB o Bluetooth.' : 'Toca aquí para usar un lector USB o Bluetooth.'}
            </p>
          </section>

          <section className="reads" aria-labelledby="reads-title">
            <div className="reads__head">
              <h2 id="reads-title" className="reads__title">
                Últimas lecturas
              </h2>
              {history.length > 0 && <span className="muted num">{history.length}</span>}
            </div>
            {history.length === 0 ? (
              <p className="reads__empty">Aquí aparecerá cada boleto que valides en esta sesión.</p>
            ) : (
              <ol className="reads__list">
                {history.map((h) => (
                  <li key={h.at} className={`reads__item reads__item--${VERDICTS[h.veredicto].tone}`}>
                    <VerdictSymbol kind={VERDICTS[h.veredicto].symbol} className="reads__sym" />
                    <span className="reads__main">
                      <strong>{h.veredicto}</strong>
                      <span className="reads__seat" title={h.motivo}>
                        {h.boleto ? `${zoneLabel(h.boleto.zona)}, ${h.boleto.fila}-${h.boleto.numero}` : h.motivo}
                      </span>
                    </span>
                    <span className="num reads__time">{formatTime(h.at)}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <details className="fold manual">
            <summary>Pegar el código a mano</summary>
            <form
              className="form fold__body"
              onSubmit={(e) => {
                e.preventDefault();
                lastScan.current = { content: '', at: 0 };
                submit(manualText);
              }}
            >
              <label className="visually-hidden" htmlFor="manual">
                Contenido del código QR
              </label>
              <textarea id="manual" className="textarea" placeholder="B1~eyJhbGciOi…~…" value={manualText} onChange={(e) => setManualText(e.target.value)} spellCheck={false} />
              {manualText && (
                <p className={`manual__parse ${parsed ? 'muted' : 'warn-text'}`}>
                  {parsed ? (
                    <>
                      Formato B1, ventana <span className="mono">{parsed.w}</span>, sesión <span className="mono">{ellipsize(parsed.sessionId, 6, 4)}</span>
                    </>
                  ) : (
                    'No parece un código B1. Lo enviaremos igual para que el servicio de acceso lo juzgue.'
                  )}
                </p>
              )}
              <Button variant="primary" block loading={busy} disabled={!manualText.trim()}>
                Validar código
              </Button>
            </form>
          </details>

          <section className="device-line">
            <p>
              <strong>{device.device_name}</strong>, serie <span className="mono">{ellipsize(String(device.serial || ''), 10, 4)}</span>
            </p>
            <p className="muted">Cada validación va firmada con la llave ECDSA de este dispositivo, que no se puede exportar, y con su certificado X.509.</p>
            <div className="device-line__actions">
              <Button size="sm" variant="tinted" onClick={testDevice}>
                Probar firma
              </Button>
              <button type="button" className="link-btn link-btn--danger" onClick={forget}>
                Olvidar dispositivo
              </button>
            </div>
          </section>
        </div>
      </div>

      {verdict && <VerdictOverlay result={verdict} onClose={closeVerdict} />}
    </main>
  );
}
