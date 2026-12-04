export const AUTOMATIC_CAMERA = { id: 'auto', label: 'Automática · trasera preferida', facing: 'back' };
export const NATIVE_CAMERAS = [
  { id: 'back', label: 'Cámara trasera', facing: 'back' },
  { id: 'front', label: 'Cámara frontal', facing: 'front' },
];
export function browserCameras(devices) {
  const seen = new Set();
  return devices.filter((device) => device.kind === 'videoinput' && device.deviceId && !seen.has(device.deviceId) && seen.add(device.deviceId))
    .map((device, index) => ({ id: device.deviceId, deviceId: device.deviceId, label: device.label || `Cámara ${index + 1}`, facing: 'back' }));
}
export function lensCameras(lenses, facing) {
  const seen = new Set();
  return [...NATIVE_CAMERAS, ...lenses.filter((lens) => lens.deviceType && !seen.has(lens.deviceType) && seen.add(lens.deviceType))
    .map((lens) => ({ id: `${facing}:${lens.deviceType}`, label: `${facing === 'front' ? 'Frontal' : 'Trasera'} · ${lens.localizedName || 'Lente'}`, facing, lens: lens.deviceType }))];
}
