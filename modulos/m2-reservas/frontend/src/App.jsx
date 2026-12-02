import { Suspense, lazy } from 'react';
import { Route, Routes } from 'react-router-dom';
import Layout from './components/Layout.jsx';
import RequireRole from './components/RequireRole.jsx';
import { StateBlock } from './components/ui.jsx';
import Cartelera from './pages/Cartelera.jsx';
import Evento from './pages/Evento.jsx';
import Login from './pages/Login.jsx';
import Registro from './pages/Registro.jsx';
import NotFound from './pages/NotFound.jsx';

// Páginas pesadas o de un solo rol se cargan bajo demanda (jsQR, @peculiar/x509, qrcode).
const Checkout = lazy(() => import('./pages/Checkout.jsx'));
const Wallet = lazy(() => import('./pages/Wallet.jsx'));
const Ticket = lazy(() => import('./pages/Ticket.jsx'));
const Escaner = lazy(() => import('./pages/staff/Escaner.jsx'));
const Aforo = lazy(() => import('./pages/staff/Aforo.jsx'));
const Admin = lazy(() => import('./pages/admin/Admin.jsx'));
const ComoFunciona = lazy(() => import('./pages/ComoFunciona.jsx'));

const Loading = () => (
  <main className="page page--narrow">
    <StateBlock kind="loading" title="Cargando…" />
  </main>
);

export default function App() {
  return (
    <Suspense fallback={<Loading />}>
      <Routes>
        <Route element={<Layout />}>
          {/* RF-42 Cartelera */}
          <Route index element={<Cartelera />} />
          {/* RF-43..RF-47 Mapa interactivo, bloqueo y actualizaciones firmadas */}
          <Route path="eventos/:id" element={<Evento />} />
          {/* RF-01..RF-04 */}
          <Route path="login" element={<Login />} />
          <Route path="registro" element={<Registro />} />
          {/* RF-26..RF-33 */}
          <Route path="checkout" element={<RequireRole roles={['buyer', 'admin']}><Checkout /></RequireRole>} />
          {/* RF-19..RF-25 (abre sin sesión si hay copia local cifrada) */}
          <Route path="wallet" element={<RequireRole allowOffline><Wallet /></RequireRole>} />
          <Route path="wallet/:ticketId" element={<RequireRole allowOffline><Ticket /></RequireRole>} />
          {/* RF-34..RF-40 */}
          <Route path="staff/escaner" element={<RequireRole roles={['staff', 'admin']}><Escaner /></RequireRole>} />
          <Route path="staff/aforo" element={<RequireRole roles={['staff', 'admin']}><Aforo /></RequireRole>} />
          {/* RF-05, RF-06, RF-16..RF-18, RF-41 */}
          <Route path="admin" element={<RequireRole roles={['admin']}><Admin /></RequireRole>} />
          <Route path="como-funciona" element={<ComoFunciona />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
