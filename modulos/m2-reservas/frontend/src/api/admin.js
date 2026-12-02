/** M1 — Administración (CONTRATOS §3). RF-05, RF-06, RF-16, RF-17, RF-18. */
import { api } from './client.js';

export const listUsers = () => api('/api/users');
export const createUser = (data) => api('/api/users', { method: 'POST', body: data });
export const updateUser = (id, data) => api(`/api/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: data });

export const crearCodigoEnrolamiento = (deviceName) => api('/api/devices/enrollment-codes', { method: 'POST', body: { device_name: deviceName } });
export const listDevices = () => api('/api/devices');
export const revocarDevice = (deviceId) => api(`/api/devices/${encodeURIComponent(deviceId)}/revoke`, { method: 'POST' });
/** Público: el dispositivo canjea el código de un solo uso por un certificado. */
export const enrolarDevice = (code, csrPem) => api('/api/devices/enroll', { method: 'POST', body: { code, csr_pem: csrPem }, auth: false });

export const getSecurityLog = () => api('/api/security-log');
