import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { StateBlock } from './ui.jsx';

/** Protege rutas por rol (RF-05). La autorización real la hace cada servicio; esto es solo UX. */
export default function RequireRole({ roles, children, allowOffline }) {
  const { isAuthenticated, role } = useAuth();
  const location = useLocation();
  if (!isAuthenticated) {
    if (allowOffline) return children;
    return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  }
  if (roles && !roles.includes(role)) {
    return (
      <main className="page page--narrow">
        <StateBlock kind="error" icon="lock" title="Esta sección no es para tu rol" action={<Link className="btn" to="/">Volver a la cartelera</Link>}>
          Tu cuenta no tiene permiso para abrir esta página. Si crees que es un error, pide a un administrador que revise tu rol.
        </StateBlock>
      </main>
    );
  }
  return children;
}
