import React, { useEffect, useRef } from 'react';
import { Platform, StyleSheet } from 'react-native';
import { CameraView } from 'expo-camera';
import { lensCameras, NATIVE_CAMERAS } from './cameras.mjs';

export async function discoverCameras() { return NATIVE_CAMERAS; }
export function watchCameras(_callback) { return () => {}; }

/** @param {any} props */
export default function DeviceCamera({ selected, torch, onReady, onError, onCameras, onBarcode, scanning }) {
  const camera = useRef(null), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function ready() {
    onReady({ torchAvailable: selected.facing !== 'front' });
    if (Platform.OS === 'ios') {
      try {
        const lenses = await camera.current?.getAvailableLensesAsync();
        if (alive.current) onCameras(lensCameras(lenses || [], selected.facing));
      } catch { if (alive.current) onCameras(NATIVE_CAMERAS); }
    } else onCameras(NATIVE_CAMERAS);
  }
  return <CameraView ref={camera} style={StyleSheet.absoluteFill} facing={selected.facing || 'back'} selectedLens={selected.lens} enableTorch={torch && selected.facing !== 'front'}
    barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={scanning ? onBarcode : undefined} onCameraReady={ready}
    onAvailableLensesChanged={(event) => onCameras(lensCameras(event.lenses || [], selected.facing))}
    onMountError={() => onError('No se pudo abrir esta cámara. Elige otra o cierra las apps que la estén usando.')} />;
}
