/** RF-05/RF-06: alta de usuarios, cambio de rol y desactivación (revoca sus sesiones en M1). */
import { useMemo, useState } from 'react';
import { createUser, listUsers, updateUser } from '../../api/admin.js';
import { PASSWORD_RULES } from '../../api/auth.js';
import { asList, errorMessage } from '../../api/client.js';
import { useAuth } from '../../auth/AuthContext.jsx';
import { Icon } from '../../components/Icons.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Button, Estado, Modal, Notice, StateBlock } from '../../components/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { ROLE_LABEL } from '../../lib/format.js';

const ROLES = ['buyer', 'staff', 'admin', 'organizer'];

function NuevoUsuario({ onClose, onCreated }) {
  const [f, setF] = useState({ nombre: '', email: '', password: '', role: 'staff' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const rules = PASSWORD_RULES.map((r) => ({ ...r, ok: r.test(f.password) }));
  const valid = f.nombre.trim().length >= 2 && /\S+@\S+\.\S+/.test(f.email) && rules.every((r) => r.ok);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await createUser({ ...f, email: f.email.trim(), nombre: f.nombre.trim() });
      onCreated();
    } catch (err) {
      setError(err.status === 409 ? 'Ya existe un usuario con ese correo.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose} labelledBy="nu-title">
      <form className="form" onSubmit={submit}>
        <h2 id="nu-title" className="modal__head">Nuevo usuario</h2>
        <div className="field">
          <label htmlFor="nu-nombre">Nombre</label>
          <input id="nu-nombre" className="input" value={f.nombre} onChange={set('nombre')} />
        </div>
        <div className="field">
          <label htmlFor="nu-email">Correo</label>
          <input id="nu-email" className="input" type="email" value={f.email} onChange={set('email')} />
        </div>
        <div className="field">
          <label htmlFor="nu-pw">Contraseña inicial</label>
          <input id="nu-pw" className="input" type="password" autoComplete="new-password" value={f.password} onChange={set('password')} />
          <ul className="rules">
            {rules.map((r) => (
              <li key={r.id} className={r.ok ? 'ok' : ''}>
                {r.label}
              </li>
            ))}
          </ul>
        </div>
        <div className="field">
          <label htmlFor="nu-role">Rol</label>
          <select id="nu-role" className="select" value={f.role} onChange={set('role')}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
        </div>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" loading={busy} disabled={!valid}>
            Crear usuario
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export default function Usuarios() {
  const { user: me } = useAuth();
  const toast = useToast();
  const { data, error, loading, reload, setData } = useAsync(() => listUsers(), []);
  const [creating, setCreating] = useState(false);
  const [q, setQ] = useState('');
  const [pending, setPending] = useState(null);
  const users = asList(data, 'usuarios', 'users');
  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? users.filter((u) => `${u.nombre} ${u.email} ${u.role}`.toLowerCase().includes(s)) : users;
  }, [users, q]);

  const patch = async (u, changes, okMsg) => {
    setPending(u.id);
    try {
      const updated = await updateUser(u.id, changes);
      setData(users.map((x) => (x.id === u.id ? { ...x, ...changes, ...(updated && typeof updated === 'object' ? updated : {}) } : x)));
      toast.ok(okMsg);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="stack">
      <div className="admin-bar">
        <input className="input admin-search" placeholder="Buscar por nombre, correo o rol" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar usuarios" />
        <Button variant="primary" size="sm" onClick={() => setCreating(true)}>
          <Icon name="plus" /> Nuevo usuario
        </Button>
      </div>
      {loading && !data ? (
        <div className="placeholder" style={{ height: 240 }} />
      ) : error && !data ? (
        <StateBlock kind="error" title="No pudimos cargar los usuarios" action={<Button onClick={reload}>Reintentar</Button>}>
          {errorMessage(error)}.
        </StateBlock>
      ) : filtered.length === 0 ? (
        <StateBlock icon="users" title={q ? 'Ningún usuario coincide' : 'No hay usuarios'}>
          {q ? 'Prueba con otra parte del nombre o del correo.' : 'Crea el primero con el botón Nuevo usuario.'}
        </StateBlock>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Nombre</th>
                <th scope="col">Correo</th>
                <th scope="col">Rol</th>
                <th scope="col">Estado</th>
                <th scope="col">
                  <span className="visually-hidden">Acciones</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((u) => {
                const self = me?.id === u.id;
                const activo = u.activo !== false;
                return (
                  <tr key={u.id} className={activo ? '' : 'is-muted'}>
                    <td>
                      <strong>{u.nombre}</strong>
                      {self && <span className="muted"> (tú)</span>}
                    </td>
                    <td className="break">{u.email}</td>
                    <td>
                      <select
                        className="select select--sm"
                        value={u.role}
                        disabled={self || pending === u.id}
                        onChange={(e) => patch(u, { role: e.target.value }, `Rol de ${u.nombre} cambiado a ${ROLE_LABEL[e.target.value]}.`)}
                        aria-label={`Rol de ${u.nombre}`}
                      >
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <Estado tone={activo ? 'ok' : 'bad'}>{activo ? 'Activo' : 'Inactivo'}</Estado>
                    </td>
                    <td className="actions">
                      {!self &&
                        (activo ? (
                          <button
                            type="button"
                            className="link-btn link-btn--danger"
                            disabled={pending === u.id}
                            onClick={() => window.confirm(`¿Desactivar a ${u.nombre}? Se cerrarán todas sus sesiones.`) && patch(u, { activo: false }, `Desactivaste a ${u.nombre} y cerraste sus sesiones.`)}
                          >
                            Desactivar
                          </button>
                        ) : (
                          <button type="button" className="link-btn" disabled={pending === u.id} onClick={() => patch(u, { activo: true }, `Reactivaste a ${u.nombre}.`)}>
                            Reactivar
                          </button>
                        ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {creating && (
        <NuevoUsuario
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            toast.ok('Creaste el usuario.');
            reload();
          }}
        />
      )}
    </div>
  );
}
