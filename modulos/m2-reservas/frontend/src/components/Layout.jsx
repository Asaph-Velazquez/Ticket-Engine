import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { useOnline } from '../hooks/useNow.js';
import { ROLE_LABEL } from '../lib/format.js';
import { Glyph, Icon } from './Icons.jsx';

/** Navegación según rol (RF-05): cada rol ve solo lo que puede usar. */
function navFor(role) {
  const cartelera = { to: '/', label: 'Cartelera', short: 'Cartelera', icon: 'ticket', end: true };
  const wallet = { to: '/wallet', label: 'Mis boletos', short: 'Boletos', icon: 'wallet' };
  const escaner = { to: '/staff/escaner', label: 'Escáner', short: 'Escáner', icon: 'scan' };
  const aforo = { to: '/staff/aforo', label: 'Aforo', short: 'Aforo', icon: 'gauge' };
  const admin = { to: '/admin', label: 'Administración', short: 'Admin', icon: 'settings' };
  const guia = { to: '/como-funciona', label: 'Cómo funciona', short: 'Cómo funciona', icon: 'book' };
  const entrar = { to: '/login', label: 'Iniciar sesión', short: 'Entrar', icon: 'user', mobileOnly: true };
  switch (role) {
    case 'admin':
      // En el teléfono caben cinco pestañas: Mis boletos queda en el menú de la cuenta.
      return [cartelera, admin, escaner, aforo, { ...wallet, desktopOnly: true }, guia];
    case 'staff':
      return [escaner, aforo, cartelera, guia];
    case 'buyer':
    case 'organizer':
      return [cartelera, wallet, guia];
    default:
      return [cartelera, guia, entrar];
  }
}

const initials = (name) =>
  String(name || '?')
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toLocaleUpperCase('es-MX'))
    .join('');

function AccountMenu() {
  const { user, role, logout } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const name = user?.nombre || user?.email;

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onLogout = async () => {
    setOpen(false);
    await logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="account" ref={ref}>
      <button type="button" className="account__btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="avatar" aria-hidden="true">
          {initials(name)}
        </span>
        <span className="visually-hidden">Cuenta de {name}</span>
      </button>
      {open && (
        <div className="account__menu" role="menu" aria-label="Cuenta">
          <div className="account__who">
            <strong>{name}</strong>
            {user?.nombre && user?.email && <span className="break">{user.email}</span>}
            <span>{ROLE_LABEL[role] || role}</span>
          </div>
          {role === 'admin' && (
            <Link role="menuitem" className="account__item" to="/wallet">
              Mis boletos
            </Link>
          )}
          <button type="button" role="menuitem" className="account__item" onClick={onLogout}>
            Cerrar sesión
          </button>
        </div>
      )}
    </div>
  );
}

function Header() {
  const { role, isAuthenticated } = useAuth();
  const { pathname } = useLocation();
  const onAuthPage = pathname === '/login' || pathname === '/registro';
  const items = navFor(isAuthenticated ? role : null).filter((i) => !i.mobileOnly);

  return (
    <header className="gnav">
      <div className="gnav__inner">
        <Link to="/" className="wordmark" aria-label="Taquilla ESCOM, ir a la cartelera">
          <Glyph size={20} />
          <span>Taquilla</span>
        </Link>
        <nav className="gnav__links" aria-label="Principal">
          {items.map((i) => (
            <NavLink key={i.to} to={i.to} end={i.end}>
              {i.label}
            </NavLink>
          ))}
        </nav>
        <div className="gnav__end">
          {isAuthenticated ? (
            <AccountMenu />
          ) : onAuthPage ? null : (
            <Link to="/login" className="gnav__signin">
              Iniciar sesión
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}

function TabBar() {
  const { role, isAuthenticated } = useAuth();
  const items = navFor(isAuthenticated ? role : null)
    .filter((i) => !i.desktopOnly)
    .slice(0, 5);
  return (
    <nav className="tabbar" aria-label="Principal (móvil)">
      {items.map((i) => (
        <NavLink key={i.to} to={i.to} end={i.end} className="tabbar__item">
          <Icon name={i.icon} />
          <span>{i.short}</span>
        </NavLink>
      ))}
    </nav>
  );
}

/** Escenas oscuras: el mapa del auditorio, la puerta (escáner, aforo) y Cómo funciona. */
const isDark = (p) => p.startsWith('/eventos/') || p.startsWith('/staff/') || p === '/como-funciona';
/** Fondo agrupado gris (#F5F5F7): listas y hojas al estilo iOS. */
const isGrouped = (p) => p.startsWith('/admin') || p.startsWith('/checkout') || p.startsWith('/wallet');

export default function Layout() {
  const online = useOnline();
  const { expired, dismissExpired } = useAuth();
  const { pathname } = useLocation();
  const dark = isDark(pathname);
  const grouped = !dark && isGrouped(pathname);
  // En el mapa la hoja de selección ocupa la parte inferior: la barra de pestañas se oculta (como una vista apilada en iOS).
  const tabbar = !pathname.startsWith('/eventos/');

  useEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#000000' : grouped ? '#f5f5f7' : '#ffffff');
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  }, [dark, grouped]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <div className={['app', dark && 'app--dark theme-dark', grouped && 'app--grouped', tabbar && 'app--tabbar'].filter(Boolean).join(' ')}>
      <Header />
      {!online && <div className="net-banner">Estás sin conexión. Tus boletos siguen disponibles desde la copia cifrada de este dispositivo.</div>}
      {expired && (
        <div className="net-banner" role="alert">
          Tu sesión terminó. <Link to="/login" onClick={dismissExpired}>Inicia sesión de nuevo</Link>
        </div>
      )}
      <Outlet />
      {tabbar && <TabBar />}
    </div>
  );
}
