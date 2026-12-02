/**
 * Reloj corregido contra el servidor.
 *
 * El QR dinámico usa ventanas de 15 s (RF-24) y las firmas del escáner llevan timestamp (±60 s, §8).
 * Si el reloj del teléfono está adelantado o atrasado unos segundos, M6 vería una ventana distinta y
 * marcaría "Replay". Por eso se estima el desfase con el header `Date` de cada respuesta del API
 * (resolución de 1 s) y se aplica solo si supera 1.5 s, para no introducir ruido.
 */
const KEY = 'boletos.clockOffsetMs';
let offsetMs = 0;
try {
  offsetMs = Number(localStorage.getItem(KEY)) || 0;
} catch {
  /* almacenamiento bloqueado: se usa el reloj local */
}

export function observeServerDate(dateHeader) {
  if (!dateHeader) return;
  const server = Date.parse(dateHeader);
  if (Number.isNaN(server)) return;
  const estimate = server + 500 - Date.now(); // el header trunca al segundo: +0.5 s es el punto medio
  const next = Math.abs(estimate) > 1500 ? Math.round(estimate) : 0;
  if (next !== offsetMs) {
    offsetMs = next;
    try {
      localStorage.setItem(KEY, String(offsetMs));
    } catch {
      /* sin persistencia */
    }
  }
}

export const nowMs = () => Date.now() + offsetMs;
export const nowSec = () => Math.floor(nowMs() / 1000);
export const clockOffsetMs = () => offsetMs;
