/** RF-01 Registro de comprador: contraseña ≥ 12 con letra y dígito; email válido; nombre 2–100. */
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { PASSWORD_RULES } from '../api/auth.js';
import { errorMessage } from '../api/client.js';
import { Button, Notice } from '../components/ui.jsx';
import AuthAside from './AuthAside.jsx';
import { Glyph } from '../components/Icons.jsx';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export default function Registro() {
  const { register, login } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [form, setForm] = useState({ nombre: '', email: '', password: '', confirm: '' });
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const rules = useMemo(() => PASSWORD_RULES.map((r) => ({ ...r, ok: r.test(form.password) })), [form.password]);
  const nombreOk = form.nombre.trim().length >= 2 && form.nombre.trim().length <= 100;
  const emailOk = EMAIL_RE.test(form.email.trim());
  const matchOk = form.confirm.length > 0 && form.confirm === form.password;
  const valid = nombreOk && emailOk && rules.every((r) => r.ok) && matchOk;

  const onSubmit = async (e) => {
    e.preventDefault();
    if (!valid) return;
    setError(null);
    setLoading(true);
    try {
      await register({ email: form.email.trim(), password: form.password, nombre: form.nombre.trim() });
      await login(form.email.trim(), form.password);
      const next = params.get('next');
      navigate(next && next.startsWith('/') && !next.startsWith('//') ? next : '/', { replace: true });
    } catch (err) {
      setError(err.status === 409 ? 'Ya existe una cuenta con ese correo. Inicia sesión.' : errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="page auth-page">
      <section className="auth">
        <div className="auth__intro">
          <Glyph size={44} className="auth__glyph" />
          <h1>Crea tu cuenta</h1>
          <p className="muted">Tus boletos quedan ligados a esta cuenta y se firman a tu nombre.</p>
        </div>
        <form className="form auth__form" onSubmit={onSubmit} noValidate>
          <div className="field">
            <label htmlFor="nombre">Nombre</label>
            <input id="nombre" className="input" autoComplete="name" maxLength={100} value={form.nombre} onChange={set('nombre')} aria-invalid={form.nombre && !nombreOk ? 'true' : undefined} />
          </div>
          <div className="field">
            <label htmlFor="email">Correo</label>
            <input id="email" className="input" type="email" inputMode="email" autoComplete="email" value={form.email} onChange={set('email')} aria-invalid={form.email && !emailOk ? 'true' : undefined} />
          </div>
          <div className="field">
            <label htmlFor="password">Contraseña</label>
            <input id="password" className="input" type="password" autoComplete="new-password" value={form.password} onChange={set('password')} aria-describedby="pw-rules" />
            <ul className="rules" id="pw-rules" aria-label="Requisitos de la contraseña">
              {rules.map((r) => (
                <li key={r.id} className={r.ok ? 'ok' : ''}>
                  {r.label}
                </li>
              ))}
            </ul>
          </div>
          <div className="field">
            <label htmlFor="confirm">Confirma la contraseña</label>
            <input id="confirm" className="input" type="password" autoComplete="new-password" value={form.confirm} onChange={set('confirm')} aria-invalid={form.confirm && !matchOk ? 'true' : undefined} />
            {form.confirm && !matchOk && <span className="field__hint bad-text">Las contraseñas no coinciden. Escríbela igual en los dos campos.</span>}
          </div>
          {error && <Notice kind="error">{error}</Notice>}
          <Button variant="primary" size="lg" block loading={loading} disabled={!valid}>
            Crear cuenta
          </Button>
        </form>
        <p className="auth-switch">
          ¿Ya tienes cuenta? <Link to="/login">Inicia sesión</Link>
        </p>
      </section>
      <AuthAside />
    </main>
  );
}
