import { Link } from 'react-router-dom';
import { StateBlock } from '../components/ui.jsx';

export default function NotFound() {
  return (
    <main className="page page--narrow">
      <StateBlock icon="ticket" title="Esta página no existe" action={<Link className="btn btn--primary" to="/">Ir a la cartelera</Link>}>
        Revisa la dirección o vuelve a la cartelera para elegir una función.
      </StateBlock>
    </main>
  );
}
