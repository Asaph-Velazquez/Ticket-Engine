import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUTOMATIC_CAMERA, browserCameras, lensCameras } from '../src/cameras.mjs';
test('el selector web incluye todas las cámaras y excluye micrófonos, IDs vacíos y duplicados', () => {
  const result = browserCameras([
    { kind: 'videoinput', deviceId: 'back', label: 'Trasera' },
    { kind: 'videoinput', deviceId: 'front', label: 'Frontal' },
    { kind: 'videoinput', deviceId: 'usb', label: 'Webcam USB' },
    { kind: 'videoinput', deviceId: 'usb', label: 'Duplicada' },
    { kind: 'audioinput', deviceId: 'microphone', label: 'Micrófono' },
    { kind: 'videoinput', deviceId: '', label: '' },
  ]);
  assert.deepEqual(result.map((camera) => camera.id), ['back', 'front', 'usb']);
  assert.equal(result[2].deviceId, 'usb');
  assert.equal(AUTOMATIC_CAMERA.facing, 'back');
});
test('una cámara sin nombre recibe una etiqueta comprensible', () => {
  assert.equal(browserCameras([{ kind: 'videoinput', deviceId: 'c1', label: '' }])[0].label, 'Cámara 1');
});
test('iPhone usa el ID de la lente y su nombre localizado, conservando frontal y trasera', () => {
  const lenses = lensCameras([{ deviceType: 'wide', localizedName: 'Gran angular' }, { deviceType: 'tele', localizedName: 'Teleobjetivo' }, { deviceType: 'tele', localizedName: 'Duplicada' }], 'back');
  assert.deepEqual(lenses.map((camera) => camera.id), ['back', 'front', 'back:wide', 'back:tele']);
  assert.equal(lenses[3].lens, 'tele'); assert.match(lenses[3].label, /Teleobjetivo/);
});
