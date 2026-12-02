/** RF-41: alta de eventos con zonas y precios, edición de datos generales, publicación y cancelación. */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { actualizarEvento, cancelarEvento, crearEvento, listEventos, publicarEvento } from '../../api/catalog.js';
import { asList, errorMessage } from '../../api/client.js';
import { Icon } from '../../components/Icons.jsx';
import { useToast } from '../../components/Toast.jsx';
import { Button, Estado, Modal, Notice, StateBlock } from '../../components/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { formatMoney, formatShortDate } from '../../lib/format.js';

/** "A-F" → [A..F]; "A,B,C" → [A,B,C]; "AA-AC" no se soporta (se toma literal). */
export function parseFilas(text) {
  const out = [];
  for (const part of String(text || '').split(/[,\s]+/).filter(Boolean)) {
    const m = /^([A-Za-z])\s*-\s*([A-Za-z])$/.exec(part);
    if (m) {
      const a = m[1].toUpperCase().charCodeAt(0);
      const b = m[2].toUpperCase().charCodeAt(0);
      for (let c = Math.min(a, b); c <= Math.max(a, b); c++) out.push(String.fromCharCode(c));
    } else out.push(part.toUpperCase());
  }
  return [...new Set(out)];
}

// Color de referencia de cada zona (lo guarda el catálogo). Tonos fríos de la paleta del sistema.
const ZONE_COLORS = ['#0A84FF', '#5E5CE6', '#64D2FF', '#BF5AF2', '#30D158'];
const blankZone = (i) => ({ nombre: '', precio: '', color: ZONE_COLORS[i % ZONE_COLORS.length], filas: '', asientos: '' });

function in14Days() {
  const d = new Date(Date.now() + 14 * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const GENERAL = ['nombre', 'descripcion', 'fecha', 'hora_inicio', 'hora_fin'];
const hhmm = (v) => String(v || '').slice(0, 5);

/**
 * Formulario de evento. Sin `evento` crea uno nuevo (con zonas); con `evento` edita solo los datos generales
 * (PUT /api/eventos/{id}): zonas, precios y asientos no se pueden cambiar después de crearlo.
 */
function EventoForm({ evento, onClose, onSaved }) {
  const editing = !!evento;
  const initial = useMemo(
    () =>
      editing
        ? { nombre: evento.nombre || '', descripcion: evento.descripcion || '', fecha: evento.fecha || '', hora_inicio: hhmm(evento.hora_inicio), hora_fin: hhmm(evento.hora_fin) }
        : { nombre: '', descripcion: '', fecha: in14Days(), hora_inicio: '19:00', hora_fin: '22:00' },
    [editing, evento],
  );
  const [f, setF] = useState(initial);
  const [zonas, setZonas] = useState([{ nombre: 'General', precio: '200', color: ZONE_COLORS[0], filas: 'A-H', asientos: '12' }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const setZ = (i, k) => (e) => setZonas((zs) => zs.map((z, j) => (j === i ? { ...z, [k]: e.target.value } : z)));

  const parsed = useMemo(
    () =>
      zonas.map((z) => ({
        nombre: z.nombre.trim(),
        precio_centavos: Math.round(Number(String(z.precio).replace(',', '.')) * 100),
        color: z.color.toUpperCase(),
        filas: parseFilas(z.filas),
        asientos_por_fila: parseInt(z.asientos, 10),
      })),
    [zonas],
  );
  const capacidad = parsed.reduce((s, z) => s + (z.filas.length * (z.asientos_por_fila || 0) || 0), 0);
  const zonesOk = parsed.length > 0 && parsed.every((z) => z.nombre && z.precio_centavos >= 0 && Number.isFinite(z.precio_centavos) && z.filas.length && z.asientos_por_fila > 0 && z.asientos_por_fila <= 60);

  // En edición solo se envían los campos que cambiaron (si hay boletos vendidos, M2 rechaza cambiar fecha u horario).
  const changes = useMemo(() => {
    if (!editing) return null;
    const out = {};
    for (const k of GENERAL) {
      const next = k === 'nombre' || k === 'descripcion' ? f[k].trim() : f[k];
      if (next !== (k === 'nombre' || k === 'descripcion' ? initial[k].trim() : initial[k])) out[k] = next;
    }
    return out;
  }, [editing, f, initial]);
  const changed = editing && Object.keys(changes).length > 0;
  const generalOk = f.nombre.trim().length >= (editing ? 3 : 2) && f.fecha && f.hora_inicio && f.hora_fin;
  const valid = editing ? generalOk && changed : generalOk && zonesOk;

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (editing) await actualizarEvento(evento.id, changes);
      else await crearEvento({ ...f, nombre: f.nombre.trim(), descripcion: f.descripcion.trim(), zonas: parsed });
      onSaved(f.nombre.trim());
    } catch (err) {
      setError(
        err.status === 409 && editing
          ? `${errorMessage(err)}. Puedes cambiar el nombre y la descripción; para mover la fecha, cancela la función y crea otra.`
          : `${errorMessage(err)}.`,
      );
    } finally {
      setBusy(false);
    }
  };

  const titleId = editing ? 'ee-title' : 'ne-title';
  return (
    <Modal onClose={onClose} labelledBy={titleId}>
      <form className="form" onSubmit={submit}>
        <div className="stack stack--sm modal__head">
          <h2 id={titleId}>{editing ? 'Editar evento' : 'Nuevo evento'}</h2>
          {editing && <p className="muted">Cambia los datos generales. Las zonas, los precios y los asientos quedan como se crearon.</p>}
        </div>
        <div className="field">
          <label htmlFor="ev-nombre">Nombre</label>
          <input id="ev-nombre" className="input" value={f.nombre} onChange={set('nombre')} placeholder="Noche de Jazz ESCOM" />
        </div>
        <div className="field">
          <label htmlFor="ev-desc">Descripción</label>
          <textarea id="ev-desc" className="textarea textarea--prose" rows={2} value={f.descripcion} onChange={set('descripcion')} />
        </div>
        <div className="form-row">
          <div className="field">
            <label htmlFor="ev-fecha">Fecha</label>
            <input id="ev-fecha" className="input" type="date" value={f.fecha} onChange={set('fecha')} />
          </div>
          <div className="field">
            <label htmlFor="ev-hi">Inicio</label>
            <input id="ev-hi" className="input" type="time" value={f.hora_inicio} onChange={set('hora_inicio')} />
          </div>
          <div className="field">
            <label htmlFor="ev-hf">Fin</label>
            <input id="ev-hf" className="input" type="time" value={f.hora_fin} onChange={set('hora_fin')} />
          </div>
        </div>
        {!editing && (
          <fieldset className="zones">
            <legend className="field__label">
              Zonas <span className="muted num">({capacidad} asientos en total)</span>
            </legend>
            <div className="zone-editor zone-editor--head" aria-hidden="true">
              <span>Color</span>
              <span>Nombre</span>
              <span>Precio en pesos</span>
              <span>Filas</span>
              <span>Asientos por fila</span>
              <span />
            </div>
            {zonas.map((z, i) => (
              <div key={i} className="zone-editor">
                <input type="color" className="zone-editor__color" value={z.color} onChange={setZ(i, 'color')} aria-label="Color de la zona" />
                <input className="input" placeholder="Nombre" value={z.nombre} onChange={setZ(i, 'nombre')} aria-label="Nombre de la zona" />
                <input className="input num" placeholder="Precio" inputMode="decimal" value={z.precio} onChange={setZ(i, 'precio')} aria-label="Precio en pesos" />
                <input className="input" placeholder="A-F" value={z.filas} onChange={setZ(i, 'filas')} aria-label="Filas" />
                <input className="input num" placeholder="12" inputMode="numeric" value={z.asientos} onChange={setZ(i, 'asientos')} aria-label="Asientos por fila" />
                <button type="button" className="icon-btn" disabled={zonas.length === 1} onClick={() => setZonas((zs) => zs.filter((_, j) => j !== i))} aria-label="Quitar zona">
                  <Icon name="trash" />
                </button>
              </div>
            ))}
            <div>
              <button type="button" className="link-btn zones__add" onClick={() => setZonas((zs) => [...zs, blankZone(zs.length)])}>
                <Icon name="plus" /> Agregar zona
              </button>
            </div>
            <span className="field__hint">Escribe las filas como rango (A-F) o como lista (A, B, C). El precio se guarda en centavos.</span>
          </fieldset>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        <div className="form-actions">
          <Button type="button" variant="ghost" onClick={onClose}>
            {editing ? 'Descartar cambios' : 'Cancelar'}
          </Button>
          <Button variant="primary" loading={busy} disabled={!valid}>
            {editing ? 'Guardar cambios' : 'Crear como borrador'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export default function Eventos() {
  const toast = useToast();
  const { data, error, loading, reload } = useAsync(() => listEventos({ todos: true }), []);
  const [form, setForm] = useState(null); // null | { evento?: {...} }
  const [pending, setPending] = useState(null);
  const eventos = asList(data, 'eventos');

  const act = async (e, fn, msg) => {
    setPending(e.id);
    try {
      await fn(e.id);
      toast.ok(msg);
      reload();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="stack">
      <div className="admin-bar">
        <p className="muted">Los eventos nacen como borrador. Publícalos para que aparezcan en la cartelera.</p>
        <Button variant="primary" size="sm" onClick={() => setForm({})}>
          <Icon name="plus" /> Nuevo evento
        </Button>
      </div>
      {loading && !data ? (
        <div className="placeholder" style={{ height: 200 }} />
      ) : error && !data ? (
        <StateBlock kind="error" title="No pudimos cargar los eventos" action={<Button onClick={reload}>Reintentar</Button>}>
          {errorMessage(error)}.
        </StateBlock>
      ) : eventos.length === 0 ? (
        <StateBlock icon="calendar" title="Todavía no hay eventos" action={<Button variant="primary" onClick={() => setForm({})}>Crear el primero</Button>}>
          Crea un evento con sus zonas y precios; quedará como borrador hasta que lo publiques.
        </StateBlock>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Evento</th>
                <th scope="col">Fecha</th>
                <th scope="col">Horario</th>
                <th scope="col">Estado</th>
                <th scope="col" className="num-cell">
                  Vendidos
                </th>
                <th scope="col" className="num-cell">
                  Desde
                </th>
                <th scope="col">
                  <span className="visually-hidden">Acciones</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {eventos.map((e) => (
                <tr key={e.id}>
                  <td>
                    <Link to={`/eventos/${e.id}`}>
                      <strong>{e.nombre}</strong>
                    </Link>
                  </td>
                  <td className="num">{formatShortDate(e.fecha)}</td>
                  <td className="num">
                    {e.hora_inicio} a {e.hora_fin}
                  </td>
                  <td>
                    <Estado estado={e.estado} />
                  </td>
                  <td className="num num-cell">{e.capacidad != null ? `${(e.capacidad || 0) - (e.disponibles ?? 0)} de ${e.capacidad}` : '—'}</td>
                  <td className="num num-cell">{formatMoney(e.precio_desde)}</td>
                  <td className="actions">
                    {e.estado !== 'CANCELADO' && (
                      <button type="button" className="link-btn" disabled={pending === e.id} onClick={() => setForm({ evento: e })} aria-label={`Editar ${e.nombre}`}>
                        Editar
                      </button>
                    )}
                    {e.estado === 'BORRADOR' && (
                      <button type="button" className="link-btn" disabled={pending === e.id} onClick={() => act(e, publicarEvento, `Publicaste “${e.nombre}”. Ya aparece en la cartelera.`)}>
                        Publicar
                      </button>
                    )}
                    {e.estado !== 'CANCELADO' && (
                      <button
                        type="button"
                        className="link-btn link-btn--danger"
                        disabled={pending === e.id}
                        onClick={() =>
                          window.confirm(`¿Cancelar “${e.nombre}”? Ya no se podrán comprar boletos para esta función.`) &&
                          act(e, cancelarEvento, `Cancelaste “${e.nombre}”. Ya no se venden boletos.`)
                        }
                      >
                        Cancelar
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {form && (
        <EventoForm
          evento={form.evento}
          onClose={() => setForm(null)}
          onSaved={(nombre) => {
            const editing = !!form.evento;
            setForm(null);
            toast.ok(editing ? `Guardaste los cambios de “${nombre}”.` : `Creaste “${nombre}” como borrador.`);
            reload();
          }}
        />
      )}
    </div>
  );
}
