import { Icon } from '../components/Icons.jsx';

/** Panel de las páginas de acceso: qué protege la cuenta (RF-02, RF-03, RF-07). */
const ITEMS = [
  { icon: 'lock', title: 'Contraseña con Argon2id', text: 'El servidor guarda solo un hash que cuesta 64 MiB de memoria por intento, así que adivinarla por fuerza bruta resulta carísimo.' },
  { icon: 'clock', title: 'Sesión de 15 minutos', text: 'Tu acceso es un JWT firmado con ES256. Se renueva solo, con un refresh token que cambia en cada uso.' },
  { icon: 'shield', title: 'Detección de robo de sesión', text: 'Si alguien reutiliza un refresh token viejo, se cierran todas las sesiones de esa familia.' },
  { icon: 'alert', title: 'Bloqueo tras 5 intentos', text: 'Cinco contraseñas erróneas seguidas bloquean la cuenta 15 minutos y quedan en la bitácora.' },
];

export default function AuthAside() {
  return (
    <aside className="auth-aside" aria-labelledby="aside-title">
      <h2 id="aside-title" className="auth-aside__title">
        Cómo se protege tu cuenta
      </h2>
      <ul className="auth-aside__list">
        {ITEMS.map((i) => (
          <li key={i.title}>
            <Icon name={i.icon} />
            <strong>{i.title}</strong>
            <span>{i.text}</span>
          </li>
        ))}
      </ul>
    </aside>
  );
}
