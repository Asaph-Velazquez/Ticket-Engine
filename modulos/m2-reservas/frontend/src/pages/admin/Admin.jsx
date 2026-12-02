/** Panel de administración: usuarios (RF-06), eventos (RF-41), dispositivos (RF-16/17), bitácora de seguridad (RF-18). */
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import Dispositivos from './Dispositivos.jsx';
import Eventos from './Eventos.jsx';
import Seguridad from './Seguridad.jsx';
import Usuarios from './Usuarios.jsx';

const TABS = [
  { id: 'eventos', label: 'Eventos', el: Eventos },
  { id: 'usuarios', label: 'Usuarios', el: Usuarios },
  { id: 'dispositivos', label: 'Dispositivos', el: Dispositivos },
  { id: 'seguridad', label: 'Bitácora de seguridad', el: Seguridad },
];

export default function Admin() {
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState(() => (TABS.some((t) => t.id === params.get('tab')) ? params.get('tab') : 'eventos'));
  const Current = TABS.find((t) => t.id === tab).el;
  const select = (id) => {
    setTab(id);
    setParams({ tab: id }, { replace: true });
  };
  return (
    <main className="page page--wide admin">
      <header className="page-head admin__head">
        <div className="page-head__text">
          <h1>Administración</h1>
        </div>
      </header>
      <div className="segmented admin__tabs" role="tablist" aria-label="Secciones">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => select(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="admin-body" role="tabpanel">
        <Current />
      </div>
    </main>
  );
}
