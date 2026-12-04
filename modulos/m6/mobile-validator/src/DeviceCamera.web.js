import React, { useEffect, useRef } from 'react';
import jsQR from 'jsqr';
import { browserCameras } from './cameras.mjs';

export async function discoverCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  return browserCameras(await navigator.mediaDevices.enumerateDevices());
}
export function watchCameras(callback) {
  const devices = navigator.mediaDevices;
  devices?.addEventListener?.('devicechange', callback);
  return () => devices?.removeEventListener?.('devicechange', callback);
}
/** @param {any} props */
export default function DeviceCamera({ selected, torch, scanning, onReady, onError, onCameras, onBarcode }) {
  const video = useRef(/** @type {HTMLVideoElement | null} */ (null));
  const stream = useRef(/** @type {MediaStream | null} */ (null));
  const callbacks = useRef({ onReady, onError, onCameras, onBarcode, scanning });
  useEffect(() => { callbacks.current = { onReady, onError, onCameras, onBarcode, scanning }; }, [onReady, onError, onCameras, onBarcode, scanning]);
  useEffect(() => {
    let alive = true, timer;
    const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { willReadFrequently: true });
    const element = video.current;
    function stop() { stream.current?.getTracks().forEach((track) => track.stop()); stream.current = null; if (element) element.srcObject = null; }
    function read() {
      if (!alive) return;
      try {
        if (callbacks.current.scanning && context && element?.readyState >= 2 && element.videoWidth && element.videoHeight) {
          const scale = Math.min(1, 960 / Math.max(element.videoWidth, element.videoHeight));
          canvas.width = Math.round(element.videoWidth * scale); canvas.height = Math.round(element.videoHeight * scale);
          context.drawImage(element, 0, 0, canvas.width, canvas.height);
          const frame = context.getImageData(0, 0, canvas.width, canvas.height);
          const qr = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'attemptBoth' });
          if (qr?.data) callbacks.current.onBarcode({ data: qr.data, type: 'qr' });
        }
      } catch { callbacks.current.onError('No se pudo leer esta cámara. Elige otra cámara y vuelve a activarla.'); return; }
      timer = setTimeout(read, 160);
    }
    async function open() {
      try {
        if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('Usa HTTPS o localhost para permitir el acceso a las cámaras.');
        const acquired = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
          ...(selected.deviceId ? { deviceId: { exact: selected.deviceId } } : { facingMode: { ideal: selected.facing === 'front' ? 'user' : 'environment' } }),
          width: { ideal: 1280 }, height: { ideal: 720 },
        } });
        if (!alive) { acquired.getTracks().forEach((track) => track.stop()); return; }
        stream.current = acquired;
        const track = acquired.getVideoTracks()[0];
        track.addEventListener('ended', () => { if (alive) { stop(); callbacks.current.onError('La cámara se desconectó. Conéctala o elige otra cámara.'); } }, { once: true });
        element.srcObject = acquired; await element.play();
        if (!alive) return;
        const capabilities = /** @type {any} */ (track.getCapabilities?.() || {});
        callbacks.current.onReady({ torchAvailable: !!capabilities.torch, deviceId: track.getSettings?.().deviceId });
        try { const devices = await discoverCameras(); if (alive) callbacks.current.onCameras(devices); } catch { /* El vídeo puede continuar aunque no se pueda enumerar. */ }
        if (alive) read();
      } catch (error) {
        if (!alive) return;
        stop();
        callbacks.current.onError(error.name === 'OverconstrainedError' || error.name === 'NotFoundError'
          ? 'Esta cámara ya no está disponible. Elige otra cámara del dispositivo.'
          : error.name === 'NotAllowedError' ? 'Permite el acceso a la cámara desde los ajustes del navegador.'
            : error.message || 'No se pudo abrir esta cámara. Elige otra cámara.');
      }
    }
    void open(); return () => { alive = false; clearTimeout(timer); stop(); };
  }, [selected.id, selected.deviceId, selected.facing]);
  useEffect(() => {
    const track = stream.current?.getVideoTracks()[0];
    const capabilities = /** @type {any} */ (track?.getCapabilities?.() || {});
    if (capabilities.torch) void track.applyConstraints(/** @type {any} */ ({ advanced: [{ torch }] })).catch(() => {});
  }, [torch]);
  return <video ref={video} autoPlay muted playsInline aria-label="Vista de la cámara del lector" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain' }} />;
}
