/** RF-18: bitácora de seguridad de M1 encadenada por hash (logins, bloqueos, reúso de refresh, PKI…). */
import { useMemo, useState } from 'react';
import { getSecurityLog } from '../../api/admin.js';
import { asList, errorMessage } from '../../api/client.js';
import { ellipsize } from '../../crypto/encoding.js';
import { Icon } from '../../components/Icons.jsx';
import { Button, Estado, StateBlock } from '../../components/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { formatDateTime } from '../../lib/format.js';

const TYPE = {
  login_ok: { label: 'Inicio de sesión', tone: 'ok' },
  login_fail: { label: 'Contraseña incorrecta', tone: 'warn' },
  lockout: { label: 'Cuenta bloqueada', tone: 'bad' },
  refresh_reuse: { label: 'Reúso de refresh token', tone: 'bad' },
  logout: { label: 'Cierre de sesión', tone: 'off' },
  logout_all: { label: 'Cierre de todas las sesiones', tone: 'warn' },
  user_reactivated: { label: 'Usuario reactivado', tone: 'off' },
  enrollment_code_created: { label: 'Código de enrolamiento creado', tone: 'off' },
  pki_revoke: { label: 'Revocación en la PKI', tone: 'bad' },
  user_created: { label: 'Usuario creado', tone: 'off' },
  role_changed: { label: 'Cambio de rol', tone: 'warn' },
  user_deactivated: { label: 'Usuario desactivado', tone: 'bad' },
  cert_issued: { label: 'Certificado emitido', tone: 'ok' },
  cert_revoked: { label: 'Certificado revocado', tone: 'bad' },
  device_enrolled: { label: 'Dispositivo enrolado', tone: 'ok' },
  device_revoked: { label: 'Dispositivo revocado', tone: 'bad' },
};

function norm(e) {
  const tipo = e.tipo || e.evento || e.event || e.type || e.accion || 'evento';
  const ts = e.ts || e.creado_en || e.fecha || e.timestamp || e.created_at;
  const who = e.email || e.actor || e.usuario || e.user_email || e.user_id || e.sujeto || '';
  const detail = e.detalle ?? e.detail ?? e.datos ?? e.data ?? null;
  return { id: e.id ?? e.seq ?? e.hash, tipo, ts, who, detail, hash: e.hash || e.entry_hash, prev: e.prev_hash, ip: e.ip };
}

export default function Seguridad() {
  const { data, error, loading, reload } = useAsync(() => getSecurityLog(), []);
  const [filter, setFilter] = useState('todos');
  const rows = useMemo(() => {
    const list = asList(data, 'eventos', 'entradas', 'log').map(norm);
    const t = (x) => (typeof x.ts === 'number' ? x.ts : Date.parse(x.ts));
    return list.every((x) => !Number.isNaN(t(x))) ? list.sort((a, b) => t(b) - t(a)) : list.reverse();
  }, [data]);
  const isAlert = (r) => TYPE[r.tipo]?.tone === 'bad' || TYPE[r.tipo]?.tone === 'warn';
  const alerts = rows.filter(isAlert).length;
  const visible = filter === 'alertas' ? rows.filter(isAlert) : rows;

  return (
    <div className="stack">
      <div className="admin-bar">
        <div className="segmented" role="tablist" aria-label="Filtro">
          <button role="tab" aria-selected={filter === 'todos'} onClick={() => setFilter('todos')}>
            Todos<span className="count">{rows.length}</span>
          </button>
          <button role="tab" aria-selected={filter === 'alertas'} onClick={() => setFilter('alertas')}>
            Alertas<span className="count">{alerts}</span>
          </button>
        </div>
        <Button size="sm" onClick={reload} loading={loading}>
          {!loading && <Icon name="refresh" />} Actualizar
        </Button>
      </div>
      {loading && !data ? (
        <div className="placeholder" style={{ height: 260 }} />
      ) : error && !data ? (
        <StateBlock kind="error" title="No pudimos cargar la bitácora" action={<Button onClick={reload}>Reintentar</Button>}>
          {errorMessage(error)}.
        </StateBlock>
      ) : visible.length === 0 ? (
        <StateBlock icon="list" title={filter === 'alertas' ? 'Sin alertas' : 'Sin eventos registrados'}>
          {filter === 'alertas' ? 'No hay bloqueos, reúsos de sesión ni revocaciones.' : 'Los inicios de sesión y los cambios de seguridad aparecerán aquí.'}
        </StateBlock>
      ) : (
        <div className="table-wrap">
          <table className="table seclog">
            <thead>
              <tr>
                <th scope="col">Hora</th>
                <th scope="col">Evento</th>
                <th scope="col">Quién</th>
                <th scope="col">Detalle</th>
                <th scope="col">Hash encadenado</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r, i) => {
                const t = TYPE[r.tipo] || { label: r.tipo, tone: 'off' };
                return (
                  <tr key={r.id ?? i}>
                    <td className="num seclog__time">{formatDateTime(r.ts)}</td>
                    <td>
                      <Estado tone={t.tone}>{t.label}</Estado>
                    </td>
                    <td className={`break ${/^(device:)?[0-9a-f-]{20,}$/i.test(String(r.who || '')) ? 'mono' : ''}`}>{r.who ? String(r.who) : '—'}</td>
                    <td className="seclog__detail">{r.detail != null && r.detail !== '' ? <span className="hash">{typeof r.detail === 'string' ? r.detail : JSON.stringify(r.detail)}</span> : '—'}</td>
                    <td className="mono seclog__hash">
                      {r.hash ? ellipsize(r.hash, 10, 6) : '—'}
                      {r.prev ? <span className="sub">sigue a {ellipsize(r.prev, 8, 4)}</span> : null}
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
