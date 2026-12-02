const money = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 2 });

/** Montos del contrato: centavos MXN enteros. */
export const formatMoney = (centavos) => (centavos == null ? '—' : money.format(Number(centavos) / 100));

/** "YYYY-MM-DD" como fecha local (sin desfase de zona horaria). */
export function parseLocalDate(fecha) {
  if (!fecha) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(fecha);
  if (!m) return new Date(fecha);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function formatDateLong(fecha) {
  const d = parseLocalDate(fecha);
  if (!d || Number.isNaN(d.getTime())) return fecha || '';
  const s = d.toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function dateParts(fecha) {
  const d = parseLocalDate(fecha);
  if (!d || Number.isNaN(d.getTime())) return { day: '—', dayNum: '—', month: '', monthLong: '', weekday: '', weekdayLong: '', year: '' };
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  return {
    day: String(d.getDate()).padStart(2, '0'),
    dayNum: String(d.getDate()),
    month: d.toLocaleDateString('es-MX', { month: 'short' }).replace('.', ''),
    monthLong: cap(d.toLocaleDateString('es-MX', { month: 'long' })),
    weekday: d.toLocaleDateString('es-MX', { weekday: 'short' }).replace('.', ''),
    weekdayLong: cap(d.toLocaleDateString('es-MX', { weekday: 'long' })),
    year: String(d.getFullYear()),
  };
}

/** "Martes 8 de diciembre" (con año solo si no es el actual). */
export function formatDay(fecha) {
  const d = parseLocalDate(fecha);
  if (!d || Number.isNaN(d.getTime())) return fecha || '';
  const p = dateParts(fecha);
  const year = d.getFullYear() !== new Date().getFullYear() ? ` de ${p.year}` : '';
  return `${p.weekdayLong} ${p.dayNum} de ${p.monthLong.toLowerCase()}${year}`;
}

/** "Martes 8 de diciembre, 19:00 a 22:00" */
export function formatWhen(fecha, inicio, fin) {
  const day = formatDay(fecha);
  if (!inicio) return day;
  return `${day}, ${inicio}${fin ? ` a ${fin}` : ''}`;
}

/** "8 dic" */
export function formatShortDate(fecha) {
  const p = dateParts(fecha);
  return p.month ? `${p.dayNum} ${p.month}` : fecha || '';
}

/** Nombres de zona que llegan en mayúsculas ("BALCÓN") se muestran en tipo oración ("Balcón"). */
export function zoneLabel(nombre) {
  const s = String(nombre || '').trim();
  if (!s) return '';
  if (s !== s.toUpperCase()) return s;
  const lower = s.toLocaleLowerCase('es-MX');
  return lower.charAt(0).toLocaleUpperCase('es-MX') + lower.slice(1);
}

/** Folio corto y legible de un identificador (primeros 8 caracteres hexadecimales, en mayúsculas). */
export function folio(id) {
  const hex = String(id || '').replace(/[^0-9a-f]/gi, '');
  return (hex || String(id || '')).slice(0, 8).toUpperCase();
}

export function formatDateTime(value) {
  if (value == null || value === '') return '—';
  const d = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
}

export function formatTime(value) {
  const d = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
}

/** Segundos → "mm:ss". */
export function formatCountdown(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** `exp` puede llegar como segundos UNIX, milisegundos o ISO: siempre devuelve ms. */
export function toEpochMs(exp) {
  if (exp == null) return null;
  if (typeof exp === 'number') return exp < 1e12 ? exp * 1000 : exp;
  if (/^\d+$/.test(String(exp))) return toEpochMs(Number(exp));
  const t = Date.parse(exp);
  return Number.isNaN(t) ? null : t;
}

export function relativeTime(ms) {
  if (!ms) return 'nunca';
  const diff = Math.round((Date.now() - ms) / 1000);
  if (diff < 10) return 'justo ahora';
  if (diff < 60) return `hace ${diff} s`;
  if (diff < 3600) return `hace ${Math.round(diff / 60)} min`;
  if (diff < 86400) return `hace ${Math.round(diff / 3600)} h`;
  return `hace ${Math.round(diff / 86400)} d`;
}

export const ROLE_LABEL = { buyer: 'Comprador', staff: 'Staff de acceso', admin: 'Administrador', organizer: 'Organizador' };
