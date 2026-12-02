import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Icon } from './Icons.jsx';

const ToastContext = createContext(null);
const ICON = { ok: 'check', error: 'alert', warn: 'alert', info: 'info' };

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const seq = useRef(0);

  const dismiss = useCallback((id) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (message, kind = 'info', ms = 4200) => {
      const id = ++seq.current;
      setToasts((t) => [...t.slice(-3), { id, message, kind }]);
      setTimeout(() => dismiss(id), ms);
    },
    [dismiss],
  );

  const api = useMemo(
    () => ({
      ok: (m, ms) => push(m, 'ok', ms),
      error: (m, ms) => push(m, 'error', ms ?? 6000),
      warn: (m, ms) => push(m, 'warn', ms),
      info: (m, ms) => push(m, 'info', ms),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.kind}`} onClick={() => dismiss(t.id)}>
            <Icon name={ICON[t.kind]} />
            <span>{t.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);
