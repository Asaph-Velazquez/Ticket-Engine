# Matriz de cumplimiento de requerimientos funcionales

Cada RF del documento del proyecto, el módulo que lo cubre, dónde está implementado y qué prueba lo demuestra.
Pruebas: `PYTHONPATH=common:services/<svc> python3 -m pytest -q services/<svc>/tests`, `cd frontend && npm test`
y la prueba de punta a punta `python3 scripts/e2e.py` (todos los módulos corriendo).

| RF | Módulo | Estado | Implementación | Evidencia | Nota |
|---|---|---|---|---|---|
| RF-01 | M1 | Cumple | `identity/app/passwords.py`, `identity/app/main.py`, `frontend/src/pages/Registro.jsx` | `identity/tests/test_auth.py`, `scripts/e2e.py` | La verificación de email es opcional en el RF y no se implementó. |
| RF-02 | M1 | Cumple | `identity/app/main.py`, `identity/app/tokens.py`, `frontend/src/pages/AuthAside.jsx` | `identity/tests/test_auth.py`, `scripts/e2e.py` |  |
| RF-03 | M1 | Cumple | `identity/app/main.py`, `identity/app/tokens.py`, `frontend/src/pages/AuthAside.jsx` | `identity/tests/test_auth.py`, `scripts/e2e.py` |  |
| RF-04 | M1 | Cumple | `identity/app/main.py`, `identity/app/tokens.py` | `identity/tests/test_auth.py` |  |
| RF-05 | M1 | Cumple | `identity/app/main.py`, `identity/app/routes_users.py`, `frontend/src/components/Layout.jsx` | `identity/tests/test_users.py` |  |
| RF-06 | M1 | Cumple | `identity/app/main.py`, `identity/app/routes_users.py`, `frontend/src/pages/admin/Usuarios.jsx` | `identity/tests/test_users.py`, `scripts/e2e.py` |  |
| RF-07 | M1 | Cumple | `identity/app/passwords.py`, `identity/app/main.py`, `frontend/src/pages/AuthAside.jsx` | `identity/tests/test_auth.py` |  |
| RF-08 | M1 | Cumple | `identity/app/main.py`, `identity/app/tokens.py` | `identity/tests/test_auth.py`, `scripts/e2e.py` |  |
| RF-09 | M1 | Cumple | `identity/app/routes_internal.py`, `identity/app/main.py` | `identity/tests/test_users.py`, `scripts/e2e.py` |  |
| RF-10 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py` | `identity/tests/test_pki.py`, `scripts/e2e.py` |  |
| RF-11 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py` | `identity/tests/test_pki.py`, `scripts/e2e.py` |  |
| RF-12 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py` | `identity/tests/test_pki.py`, `scripts/e2e.py` |  |
| RF-13 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py` | `identity/tests/test_pki.py` |  |
| RF-14 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py` | `identity/tests/test_pki.py`, `scripts/e2e.py` |  |
| RF-15 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py` | `identity/tests/test_pki.py`, `scripts/e2e.py` |  |
| RF-16 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py`, `frontend/src/crypto/device.js` | `identity/tests/test_devices.py`, `scripts/e2e.py` |  |
| RF-17 | M1 | Cumple | `identity/app/pki.py`, `identity/app/main.py`, `frontend/src/crypto/device.js` | `identity/tests/test_devices.py`, `scripts/e2e.py` |  |
| RF-18 | M1 | Cumple | `identity/app/main.py`, `identity/app/bootstrap.py`, `frontend/src/pages/Login.jsx` | `identity/tests/test_auth.py`, `identity/tests/test_security_log.py` |  |
| RF-19 | M5 | Cumple | `wallet/app/__init__.py`, `wallet/app/schemas.py`, `frontend/src/pages/Wallet.jsx` | `wallet/tests/test_recepcion.py`, `scripts/e2e.py` |  |
| RF-20 | M5 | Cumple | `wallet/app/__init__.py`, `wallet/app/schemas.py`, `frontend/src/pages/Wallet.jsx` | `wallet/tests/test_listado.py`, `scripts/e2e.py` |  |
| RF-21 | M5 | Cumple | `wallet/app/__init__.py`, `frontend/src/crypto/storage.js` | — | Prueba de cifrado local en `frontend/tests/` (npm test). |
| RF-22 | M5 | Cumple | `wallet/app/__init__.py`, `wallet/app/routes.py`, `frontend/src/crypto/storage.js` | `scripts/e2e.py` |  |
| RF-23 | M5 | Cumple | `wallet/app/qr.py`, `wallet/app/__init__.py`, `frontend/src/crypto/qr.js` | `wallet/tests/test_qr.py`, `scripts/e2e.py` |  |
| RF-24 | M5 | Cumple | `wallet/app/qr.py`, `wallet/app/__init__.py`, `frontend/src/crypto/qr.js` | `wallet/tests/test_qr.py` |  |
| RF-25 | M5 | Cumple | `wallet/app/__init__.py`, `frontend/src/pages/Ticket.jsx` | — | Animación de barrido sobre el QR; se verifica visualmente. |
| RF-26 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py`, `frontend/src/crypto/ecdh-aesgcm.js` | `payments/tests/test_handshake_orden.py` |  |
| RF-27 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py`, `frontend/src/crypto/ecdh-aesgcm.js` | `payments/tests/test_handshake_orden.py` |  |
| RF-28 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py`, `frontend/src/pages/Checkout.jsx` | `payments/tests/test_handshake_orden.py`, `scripts/e2e.py` |  |
| RF-29 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py`, `frontend/src/pages/Checkout.jsx` | `payments/tests/test_pagos_webhook.py`, `scripts/e2e.py` | Con llaves de Stripe de prueba usa Stripe Sandbox real; sin ellas, modo simulado que firma el webhook igual. |
| RF-30 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py`, `frontend/src/pages/Checkout.jsx` | `payments/tests/test_pagos_webhook.py` | Stripe Payment Element se carga solo con llaves de prueba configuradas. |
| RF-31 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py`, `frontend/src/pages/Checkout.jsx` | `payments/tests/test_pagos_webhook.py`, `scripts/e2e.py` | La verificación HMAC sigue el esquema `Stripe-Signature` (t, v1). |
| RF-32 | M3 | Cumple | `payments/app/main.py`, `payments/app/service.py` | `payments/tests/test_pagos_webhook.py`, `scripts/e2e.py` |  |
| RF-33 | M3 | Cumple | `payments/app/routes_internal.py`, `payments/app/main.py` | `payments/tests/test_pagos_webhook.py`, `scripts/e2e.py` |  |
| RF-34 | M6 | Cumple | `access/app/routes_acceso.py`, `access/app/pki.py`, `frontend/src/crypto/device.js` | `access/tests/test_dispositivo.py` | Cámara (getUserMedia + jsQR), lector externo tipo teclado y pegado manual. |
| RF-35 | M6 | Cumple | `access/app/routes_acceso.py`, `access/app/boleto_jws.py`, `frontend/src/pages/staff/Escaner.jsx` | `access/tests/test_validar.py`, `scripts/e2e.py` |  |
| RF-36 | M6 | Cumple | `access/app/routes_acceso.py`, `access/app/qr.py`, `frontend/src/pages/staff/Escaner.jsx` | `access/tests/test_validar.py`, `scripts/e2e.py` |  |
| RF-37 | M6 | Cumple | `access/app/routes_acceso.py`, `access/app/validacion.py`, `frontend/src/pages/staff/Escaner.jsx` | `access/tests/test_validar.py`, `scripts/e2e.py` |  |
| RF-38 | M6 | Cumple | `access/app/routes_acceso.py`, `access/app/main.py`, `frontend/src/pages/staff/Escaner.jsx` | `access/tests/test_validar.py`, `access/tests/test_notificaciones.py` |  |
| RF-39 | M6 | Cumple | `access/app/main.py`, `access/app/validacion.py`, `frontend/src/pages/staff/Aforo.jsx` | `access/tests/test_bitacora.py`, `scripts/e2e.py` |  |
| RF-40 | M6 | Cumple | `access/app/__init__.py`, `access/app/clients.py`, `frontend/src/pages/staff/Aforo.jsx` | `access/tests/test_aforo.py`, `scripts/e2e.py` |  |
| RF-41 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/__init__.py`, `frontend/src/pages/admin/Admin.jsx` | `catalog/tests/test_eventos.py` | Crear, editar, publicar y cancelar desde Administración. |
| RF-42 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/__init__.py`, `frontend/src/pages/Cartelera.jsx` | `catalog/tests/test_eventos.py`, `scripts/e2e.py` |  |
| RF-43 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/__init__.py`, `frontend/src/components/SeatMap.jsx` | `catalog/tests/test_eventos.py`, `scripts/e2e.py` |  |
| RF-44 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/config.py`, `frontend/src/pages/Evento.jsx` | `catalog/tests/test_bloqueos.py`, `scripts/e2e.py` |  |
| RF-45 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/config.py`, `frontend/src/pages/Evento.jsx` | `catalog/tests/test_bloqueos.py`, `scripts/e2e.py` |  |
| RF-46 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/config.py`, `frontend/src/crypto/hmac.js` | `catalog/tests/test_mapa_ws.py`, `scripts/e2e.py` |  |
| RF-47 | M2 | Cumple | `catalog/app/routes_ws.py`, `catalog/app/main.py`, `frontend/src/crypto/hmac.js` | `catalog/tests/test_mapa_ws.py`, `scripts/e2e.py` |  |
| RF-48 | M2 | Cumple | `catalog/app/main.py`, `catalog/app/config.py`, `frontend/src/pages/Evento.jsx` | `catalog/tests/test_expiracion.py`, `catalog/tests/test_internos.py` |  |
| RF-49 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/__init__.py` | `issuance/tests/test_emision.py` |  |
| RF-50 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/jws.py` | `issuance/tests/test_emision.py` | Payload mínimo (evt.id, asiento, orden, vigencia, hash de identidad) para que el QR sea legible; nombre y fecha del evento van en el resumen de la wallet. |
| RF-51 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/__init__.py` | `issuance/tests/test_emision.py` |  |
| RF-52 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/jws.py`, `frontend/src/crypto/encoding.js` | `issuance/tests/test_emision.py` |  |
| RF-53 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/__init__.py` | `issuance/tests/test_emision.py` |  |
| RF-54 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/__init__.py` | `issuance/tests/test_emision.py` |  |
| RF-55 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/__init__.py` | `issuance/tests/test_emision.py` |  |
| RF-56 | M4 | Cumple | `issuance/app/main.py`, `issuance/app/jws.py` | `issuance/tests/test_verificacion.py`, `scripts/e2e.py` |  |

## Lo que depende del equipo (no del código)
- **RF-29 a RF-31 con Stripe real**: crear una cuenta de Stripe en modo de prueba y configurar `STRIPE_SECRET_KEY`,
  `STRIPE_PUBLISHABLE_KEY` y `STRIPE_WEBHOOK_SECRET` (pasos en `docs/DESPLIEGUE.md`).
- **Integración con los otros equipos**: cada equipo construye su módulo. El contrato de M2 que deben acordar los Tech Leads
  está en `docs/CONTRATOS.md` sección 4; si otro equipo expone rutas distintas, se ajusta `services/catalog/app/clients.py`
  o el contrato.
- **Documento compartido**: RF, RNF y CU del Módulo 2 en amarillo claro (`entregables/modulo-2/RNF-CU-Modulo-2.docx`).
