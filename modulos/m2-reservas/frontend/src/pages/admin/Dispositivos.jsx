/** RF-16 códigos de enrolamiento de un solo uso (10 min) · RF-17 revocación de dispositivos. */
import { useState } from 'react';
import { crearCodigoEnrolamiento, listDevices, revocarDevice } from '../../api/admin.js';
import { asList, errorMessage } from '../../api/client.js';
import { ellipsize } from '../../crypto/encoding.js';
import { Icon } from '../../components/Icons.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Button, Estado, StateBlock } from '../../components/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useNow } from '../../hooks/useNow.js';
import { formatCountdown, formatDateTime, toEpochMs } from '../../lib/format.js';

function CodeCard({ code, onDone }) {
  const now = useNow(1000);
  const toast = useToast();
  const exp = toEpochMs(code.expires_at);
  const left = exp ? Math.max(0, Math.round((exp - now) / 1000)) : null;
  const expired = left === 0;
  return (
    <section className={`code-card ${expired ? 'is-expired' : ''}`} aria-live="polite" aria-labelledby="code-title">
      <div className="code-card__head">
        <h3 id="code-title">Código para “{code.device_name}”</h3>
        <button className="link-btn link-btn--quiet" onClick={onDone}>
          Cerrar
        </button>
      </div>
      <p className="muted">En el dispositivo, abre Escáner y escribe este código. Sirve una sola vez.</p>
      <div className="code-card__code mono" aria-label={`Código ${code.code.split('').join(' ')}`}>
        {code.code.split('').map((c, i) => (
          <span key={i}>{c}</span>
        ))}
      </div>
      <div className="code-card__foot">
        <span className={`num ${expired ? 'bad-text' : left < 120 ? 'warn-text' : 'muted'}`}>{expired ? 'Este código expiró. Genera otro.' : `Vence en ${formatCountdown(left)}`}</span>
        <Button
          size="sm"
          variant="tinted"
          onClick={() =>
            navigator.clipboard
              ?.writeText(code.code)
              .then(() => toast.ok('Copiaste el código.'))
              .catch(() => toast.error('No se pudo copiar. Selecciona el código y cópialo a mano.'))
          }
        >
          <Icon name="copy" /> Copiar código
        </Button>
      </div>
    </section>
  );
}

export default function Dispositivos() {
  const toast = useToast();
  const { data, error, loading, reload } = useAsync(() => listDevices(), []);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState(null);
  const [pending, setPending] = useState(null);
  const devices = asList(data, 'devices', 'dispositivos');

  const generate = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await crearCodigoEnrolamiento(name.trim());
      setCode({ ...r, device_name: name.trim() });
      setName('');
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (d) => {
    if (!window.confirm(`¿Revocar “${d.name}”? Su certificado entra a la CRL y ya no podrá validar boletos.`)) return;
    setPending(d.device_id);
    try {
      await revocarDevice(d.device_id);
      toast.ok(`Revocaste “${d.name}”. Ya no puede validar boletos.`);
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="stack stack--lg">
      <div className="devices-top">
        <form className="form enroll-form" onSubmit={generate}>
          <div className="stack stack--sm">
            <h2>Enrolar un escáner</h2>
            <p className="muted">Genera un código de un solo uso. El dispositivo crea su llave, pide su certificado a la CA de dispositivos y queda listo.</p>
          </div>
          <div className="field">
            <label htmlFor="dev-name">Nombre del dispositivo</label>
            <input id="dev-name" className="input" placeholder="Puerta norte" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <Button variant="primary" loading={busy} disabled={name.trim().length < 2}>
              Generar código
            </Button>
          </div>
        </form>
        {code && <CodeCard code={code} onDone={() => setCode(null)} />}
      </div>

      {loading && !data ? (
        <div className="placeholder" style={{ height: 180 }} />
      ) : error && !data ? (
        <StateBlock kind="error" title="No pudimos cargar los dispositivos" action={<Button onClick={reload}>Reintentar</Button>}>
          {errorMessage(error)}.
        </StateBlock>
      ) : devices.length === 0 ? (
        <StateBlock icon="device" title="Ningún dispositivo enrolado">
          Genera un código arriba para enrolar el primer escáner.
        </StateBlock>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Dispositivo</th>
                <th scope="col">Serie del certificado</th>
                <th scope="col">Enrolado</th>
                <th scope="col">Estado</th>
                <th scope="col">
                  <span className="visually-hidden">Acciones</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => {
                const revoked = d.activo === false || !!d.revoked_at;
                const enrolled = !!d.enrolled_at;
                return (
                  <tr key={d.device_id} className={revoked ? 'is-muted' : ''}>
                    <td>
                      <strong>{d.name}</strong>
                      <span className="sub mono">{ellipsize(d.device_id, 8, 4)}</span>
                    </td>
                    <td className="mono">{d.serial ? ellipsize(String(d.serial), 12, 6) : '—'}</td>
                    <td className="num">{enrolled ? formatDateTime(d.enrolled_at) : 'Pendiente'}</td>
                    <td>
                      <Estado tone={revoked ? 'bad' : enrolled ? 'ok' : 'warn'}>{revoked ? 'Revocado' : enrolled ? 'Activo' : 'Esperando código'}</Estado>
                    </td>
                    <td className="actions">
                      {!revoked && (
                        <button type="button" className="link-btn link-btn--danger" disabled={pending === d.device_id} onClick={() => revoke(d)}>
                          Revocar
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
