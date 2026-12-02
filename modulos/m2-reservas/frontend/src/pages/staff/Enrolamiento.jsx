/**
 * RF-16 Enrolamiento del escáner: par ECDSA P-256 no exportable → CSR PKCS#10 → certificado de la
 * CA intermedia `devices` de M1, canjeando el código de un solo uso que genera el admin.
 */
import { useState } from 'react';
import { enrolarDevice } from '../../api/admin.js';
import { errorMessage } from '../../api/client.js';
import { buildDeviceCsr, describeCertificate, generateDeviceKeyPair } from '../../crypto/device.js';
import { saveDevice } from '../../crypto/storage.js';
import { Icon } from '../../components/Icons.jsx';
import { Button, Notice } from '../../components/ui.jsx';

const STEPS = [
  { key: 'keys', label: 'Generar el par de llaves ECDSA P-256', detail: 'La llave privada se crea dentro del navegador y no se puede exportar.' },
  { key: 'csr', label: 'Armar la solicitud de certificado (CSR)', detail: 'Es un PKCS#10 firmado con la llave privada, como prueba de que la tiene.' },
  { key: 'enroll', label: 'Pedir el certificado a la CA de dispositivos', detail: 'El código de un solo uso autoriza la emisión.' },
  { key: 'store', label: 'Guardar el certificado y la llave aquí', detail: 'IndexedDB conserva la llave sin exponer sus bytes.' },
];

// El código es A-Z0-9 (M1 omite caracteres ambiguos); aquí solo se normaliza a mayúsculas alfanuméricas.
const NOT_ALNUM = /[^A-Z0-9]/g;

export default function Enrolamiento({ onEnrolled }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState(() => `Puerta ${Math.floor(Math.random() * 9) + 1}`);
  const [step, setStep] = useState(-1);
  const [error, setError] = useState(null);
  const busy = step >= 0 && step < STEPS.length;

  const enroll = async (e) => {
    e.preventDefault();
    setError(null);
    try {
      setStep(0);
      const keys = await generateDeviceKeyPair();
      setStep(1);
      const csrPem = await buildDeviceCsr(keys, name);
      setStep(2);
      const r = await enrolarDevice(code, csrPem);
      setStep(3);
      let info = null;
      try {
        info = await describeCertificate(r.certificate_pem);
      } catch {
        /* solo informativo */
      }
      const device = {
        device_id: r.device_id,
        device_name: r.device_name || name,
        certificate_pem: r.certificate_pem,
        chain_pem: r.chain_pem,
        serial: r.serial || info?.serial,
        not_after: info?.notAfter?.toISOString?.() || null,
        privateKey: keys.privateKey,
        publicKey: keys.publicKey,
        enrolled_at: new Date().toISOString(),
      };
      await saveDevice(device);
      setStep(4);
      setTimeout(() => onEnrolled(device), 700);
    } catch (err) {
      setStep(-1);
      setError(
        err.status === 400 || err.status === 404 || err.status === 410 || err.status === 409
          ? 'El código no es válido, ya se usó o expiró. Pide uno nuevo al administrador.'
          : errorMessage(err),
      );
    }
  };

  return (
    <main className="page page--narrow enroll-page">
      <section className="enroll">
        <div className="enroll__intro">
          <span className="enroll__icon" aria-hidden="true">
            <Icon name="device" />
          </span>
          <h1>Enrola este dispositivo</h1>
          <p className="muted">
            Antes de validar boletos, este navegador necesita su propio certificado. Pide a la administración un código de enrolamiento: vale 10 minutos y sirve una sola vez.
          </p>
        </div>
        <form className="form" onSubmit={enroll}>
          <div className="field">
            <label htmlFor="code">Código de enrolamiento</label>
            <input
              id="code"
              className="input code-input"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={8}
              placeholder="8 caracteres"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase().replace(NOT_ALNUM, '').slice(0, 8))}
              disabled={busy}
            />
          </div>
          <div className="field">
            <label htmlFor="dname">Nombre del dispositivo</label>
            <input id="dname" className="input" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} disabled={busy} />
            <span className="field__hint">Aparece en el certificado y en la lista de dispositivos de la administración.</span>
          </div>
          {error && <Notice kind="error">{error}</Notice>}
          <Button variant="primary" size="lg" block loading={busy} disabled={code.length !== 8 || !name.trim()}>
            Enrolar dispositivo
          </Button>
        </form>
        {step >= 0 && (
          <ol className="enroll-steps" aria-live="polite">
            {STEPS.map((s, i) => (
              <li key={s.key} className={i < step ? 'done' : i === step ? 'active' : ''}>
                <span className="enroll-steps__num">{i < step ? <Icon name="check" /> : i + 1}</span>
                <div>
                  <strong>{s.label}</strong>
                  <span>{s.detail}</span>
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>
    </main>
  );
}
