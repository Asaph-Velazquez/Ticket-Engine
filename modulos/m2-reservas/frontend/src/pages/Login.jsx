/** RF-02 Inicio de sesión (JWT ES256 + refresh rotativo), RF-18 bloqueo por intentos. */
import { useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { errorMessage } from '../api/client.js';
import { Button, Notice } from '../components/ui.jsx';
import AuthAside from './AuthAside.jsx';
import { Glyph } from '../components/Icons.jsx';

export function homeFor(role) {
  if (role === 'staff') return '/staff/escaner';
  if (role === 'admin') return '/admin';
  return '/';
}

function safeNext(next) {
  // Solo rutas internas: evita redirecciones abiertas (`?next=https://otro.sitio`).
  return next && next.startsWith('/') && !next.startsWith('//') ? next : null;
}

export default function Login() {
  const { login, isAuthenticated, role } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const next = safeNext(params.get('next'));

  if (isAuthenticated && !loading) return <Navigate to={next || homeFor(role)} replace />;

  const onSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const user = await login(email.trim(), password);
      navigate(next || homeFor(user?.role), { replace: true });
    } catch (err) {
      const msg =
        err.status === 401
          ? 'Correo o contraseña incorrectos.'
          : err.status === 423
            ? 'Bloqueamos la cuenta por demasiados intentos fallidos. Vuelve a intentarlo en 15 minutos.'
            : err.status === 403
              ? 'Esta cuenta está desactivada. Pide a la administración que la reactive.'
              : errorMessage(err);
      setError({ msg, kind: err.status === 423 ? 'warn' : 'error' });
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="page auth-page">
      <section className="auth">
        <div className="auth__intro">
          <Glyph size={44} className="auth__glyph" />
          <h1>Inicia sesión</h1>
          <p className="muted">Entra con tu correo para apartar asientos, pagar y ver tus boletos.</p>
        </div>
        <form className="form auth__form" onSubmit={onSubmit} noValidate>
          <div className="field">
            <label htmlFor="email">Correo</label>
            <input id="email" className="input" type="email" autoComplete="email" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="password">Contraseña</label>
            <input id="password" className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {error && <Notice kind={error.kind}>{error.msg}</Notice>}
          <Button variant="primary" size="lg" block loading={loading} disabled={!email || !password}>
            Iniciar sesión
          </Button>
        </form>
        <p className="auth-switch">
          ¿Primera vez? <Link to={`/registro${next ? `?next=${encodeURIComponent(next)}` : ''}`}>Crea tu cuenta</Link>
        </p>
      </section>
      <AuthAside />
    </main>
  );
}
