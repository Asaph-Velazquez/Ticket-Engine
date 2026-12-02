import { useEffect } from 'react';
import { Icon } from './Icons.jsx';

export function Spinner({ label, className = '' }) {
  return <span className={`spinner ${className}`} role="status" aria-label={label || 'Cargando'} />;
}

/**
 * Botón con estado de carga.
 *  - primary: píldora de acento (la acción principal de la vista)
 *  - (sin variante) / ghost: texto de acento, sin caja
 *  - tinted: píldora con tinte suave de acento
 *  - danger: texto rojo
 */
export function Button({ variant, size, block, loading, children, className = '', ...rest }) {
  const cls = ['btn', variant && `btn--${variant}`, size && `btn--${size}`, block && 'btn--block', className].filter(Boolean).join(' ');
  return (
    <button className={cls} disabled={loading || rest.disabled} aria-busy={loading || undefined} {...rest}>
      {loading ? <Spinner /> : null}
      {children}
    </button>
  );
}

/** Bloque para estados vacío / error / carga. */
export function StateBlock({ kind = 'empty', icon, title, children, action }) {
  return (
    <div className={`state state--${kind}`}>
      {kind === 'loading' ? (
        <Spinner className="spinner--lg" />
      ) : (
        <div className="state__icon">
          <Icon name={icon || (kind === 'error' ? 'alert' : 'info')} />
        </div>
      )}
      {title && <h2 className="state__title">{title}</h2>}
      {children && <p className="state__text">{children}</p>}
      {action && <div className="state__action">{action}</div>}
    </div>
  );
}

const NOTICE_ICON = { error: 'alert', warn: 'alert', ok: 'shield' };

/** Aviso en línea. kind: error | warn | ok | (neutro). */
export function Notice({ kind, icon, children }) {
  return (
    <div className={`notice ${kind ? `notice--${kind}` : ''}`} role={kind === 'error' ? 'alert' : undefined}>
      <Icon name={icon || NOTICE_ICON[kind] || 'info'} />
      <div>{children}</div>
    </div>
  );
}

const ESTADO = {
  ACTIVO: ['ok', 'Activo'],
  PUBLICADO: ['ok', 'Publicado'],
  PAGADA: ['ok', 'Pagada'],
  DISPONIBLE: ['ok', 'Disponible'],
  USADO: ['off', 'Usado'],
  PENDIENTE: ['warn', 'Pendiente'],
  BORRADOR: ['warn', 'Borrador'],
  BLOQUEADO: ['warn', 'Apartado'],
  CANCELADO: ['bad', 'Cancelado'],
  RECHAZADA: ['bad', 'Rechazada'],
  VENDIDO: ['bad', 'Vendido'],
  REVOCADO: ['bad', 'Revocado'],
};

/** Estado como texto con un punto de color (sin pastillas). */
export function Estado({ estado, tone, children }) {
  const [t, label] = ESTADO[String(estado || '').toUpperCase()] || [tone, estado];
  return <span className={`estado ${tone || t ? `estado--${tone || t}` : ''}`}>{children || label}</span>;
}

/** Cifras tabulares (el contador no "baila" al cambiar). */
export function Digits({ value, className = '' }) {
  return (
    <span className={`digits ${className}`} aria-hidden="true">
      {String(value)}
    </span>
  );
}

export function Modal({ children, onClose, labelledBy }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={labelledBy}>
        {children}
      </div>
    </div>
  );
}
