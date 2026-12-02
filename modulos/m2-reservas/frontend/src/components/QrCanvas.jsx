import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';

const MARGIN = 2;

/**
 * Dibuja un QR en <canvas>.
 *  - Corrección de errores "L": el contenido (JWS + MAC ≈ 1 KB) es largo y en una pantalla no hay daño
 *    físico, así que se prioriza tener módulos más grandes.
 *  - Escala ENTERA por módulo y, cuando se puede, el canvas se muestra a exactamente N píxeles del dispositivo
 *    por módulo (sin reescalar): con escalas fraccionarias los módulos salen de 6 y 7 px alternados y los lectores
 *    fallan al alejarse. Si eso lo encogería demasiado (pantallas de baja densidad), llena el espacio disponible.
 *  - Siempre negro puro sobre blanco: muchos lectores no decodifican QR invertidos ni de bajo contraste.
 */
export default function QrCanvas({ value, size = 320, className, label, fitRef }) {
  const ref = useRef(null);
  const [box, setBox] = useState(0);

  // Ancho real disponible (el contenedor cambia entre teléfono y escritorio). Con `fitRef` se mide esa caja
  // externa, de modo que el contenedor inmediato puede ajustarse exactamente al tamaño del canvas.
  useEffect(() => {
    const parent = fitRef?.current || ref.current?.parentElement;
    if (!parent || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([entry]) => setBox(Math.round(entry.contentRect.width)));
    ro.observe(parent);
    return () => ro.disconnect();
  }, [fitRef]);

  useEffect(() => {
    const canvas = ref.current;
    if (!value || !canvas) return;
    try {
      const modules = QRCode.create(value, { errorCorrectionLevel: 'L' }).modules.size + MARGIN * 2;
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      const avail = box || size;
      const exact = Math.floor((avail * dpr) / modules);
      const crisp = exact >= 2 && (exact * modules) / dpr >= avail * 0.8;
      const scale = crisp ? exact : Math.max(4, Math.ceil((avail * dpr) / modules));
      QRCode.toCanvas(canvas, value, { errorCorrectionLevel: 'L', margin: MARGIN, scale, color: { dark: '#000000', light: '#FFFFFF' } })
        .then(() => {
          // la librería fija width/height en px; el tamaño visual lo controla esto
          canvas.style.width = `${crisp ? (scale * modules) / dpr : avail}px`;
          canvas.style.height = 'auto';
        })
        .catch(() => {});
    } catch {
      /* contenido demasiado largo para un QR: no debería ocurrir con el formato B1 */
    }
  }, [value, size, box]);

  return <canvas ref={ref} className={className} role="img" aria-label={label || 'Código QR'} style={{ width: '100%', height: 'auto', aspectRatio: '1' }} />;
}
