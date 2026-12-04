require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const cors = require('cors');
const { Server } = require('socket.io');

const db = require('./db');
const authService = require('./authService');
const { signScannerJwt, verifyAuditHashChain, TOTP_WINDOW_SECONDS } = require('./cryptoEngine');
const {
  buildDynamicQrForTicket,
  validateAccessQr,
  getAuditoriumStatsAndAuditSummary,
  clearBurstCache,
} = require('./validatorService');

const { startM4Sync } = require('./m4Sync');
const { startM2Sync } = require('./m2Sync');

const PORT = parseInt(process.env.PORT || '4000', 10);

function getLocalLanIp() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (
        iface.family === 'IPv4' &&
        !iface.internal &&
        !iface.address.startsWith('169.254.') &&
        !iface.address.startsWith('192.168.56.')
      ) {
        candidates.push({ name, address: iface.address });
      }
    }
  }
  const wifi = candidates.find((c) => /wi-?fi|wlan/i.test(c.name));
  if (wifi) return wifi.address;
  const ethernet = candidates.find(
    (c) => /ethernet|en0/i.test(c.name) && !/hamachi|tailscale|vbox|vmware/i.test(c.name)
  );
  return (ethernet || candidates[0])?.address || '127.0.0.1';
}

async function startServer() {
  await db.init();
  authService.init();

  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  app.use(cors());
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(path.join(__dirname, '..', 'public')));

  async function verifyPanelSession(authorization) {
    const check = await authService.verifyOperatorRequest(authorization);
    return check.valid && check.payload?.operatorId && check.payload?.jti ? check : { valid: false };
  }

  // Los datos operativos nunca son públicos, tampoco en el modo de demostración.
  app.use(['/api/tickets', '/api/audit', '/api/integration', '/api/wallet', '/api/simulator', '/api/auth/session-status'], async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const check = await verifyPanelSession(req.headers.authorization);
      if (!check.valid) return res.status(401).json({ ok: false, code: 'OPERATOR_SESSION_REQUIRED', error: 'Inicia sesión como personal autorizado para consultar el panel.' });
      next();
    } catch { res.status(503).json({ ok: false, error: 'No se pudo comprobar la sesión.' }); }
  });

  function revokeSocket(socket, reason = 'La sesión terminó.') {
    socket.emit('auth:session_revoked', { revokedJti: socket.data.session?.jti, reason });
    socket.disconnect(true);
  }
  async function emitPrivate(type, payload) {
    await Promise.all([...io.sockets.sockets.values()].map(async (socket) => {
      try {
        const check = await verifyPanelSession(socket.data.authorization);
        if (check.valid && socket.connected) socket.emit(type, payload);
        else revokeSocket(socket);
      } catch { revokeSocket(socket); }
    }));
  }
  function notifyRevocation(evt) {
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data.session?.jti === evt.revokedJti) revokeSocket(socket, evt.reason);
    }
  }
  io.use(async (socket, next) => {
    try {
      const authorization = socket.handshake.auth?.authorization;
      const check = await verifyPanelSession(authorization);
      if (!check.valid) { const error = new Error('Inicia sesión para conectar el panel.'); error.data = { code: 'OPERATOR_SESSION_REQUIRED' }; return next(error); }
      socket.data.authorization = authorization;
      socket.data.session = check.payload;
      next();
    } catch { next(new Error('No se pudo comprobar la sesión.')); }
  });

  const lanIp = getLocalLanIp();

  // Integración general: evento, zonas y aforo de la cartelera del Módulo 2 (antes que M4, para que
  // los boletos nuevos de M4 ya se ubiquen en su zona con el último evento bueno guardado).
  const m2 = startM2Sync({
    db,
    onChange: () => void emitPrivate('stats:updated', getAuditoriumStatsAndAuditSummary()),
  });

  app.get('/api/integration/m2', (req, res) => res.json(m2.status()));
  app.post('/api/integration/m2/sync', async (req, res) => res.json(await m2.syncNow()));

  // Integración general: padrón de boletos del Módulo 4 (Ticket Engine).
  const m4 = startM4Sync({
    db,
    onChange: () => void emitPrivate('stats:updated', getAuditoriumStatsAndAuditSummary()),
  });

  app.get('/api/integration/m4', (req, res) => res.json(m4.status()));
  app.post('/api/integration/m4/sync', async (req, res) => res.json(await m4.syncNow()));

  // 0. OpenAPI 3.0 Contract Specification
  app.get('/api/openapi.yaml', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'openapi.yaml'));
  });

  // 1. Health & Network Info
  app.get('/api/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.headers.authorization) return res.json({ ok: true, module: 'M6' });
    const check = await verifyPanelSession(req.headers.authorization);
    if (!check.valid) return res.status(401).json({ ok: false, error: 'Sesión no autorizada.' });
    const pki = db.getPkiInfo();
    res.json({
      ok: true,
      module: 'Módulo 6: Control de Acceso en Puertas (Validator App) y Registro de Auditoría',
      serverTime: new Date().toISOString(),
      totpWindowSeconds: TOTP_WINDOW_SECONDS,
      network: {
        lanIp,
        port: PORT,
        recommendedMobileApiUrl: `http://${lanIp}:${PORT}`,
      },
      database: {
        activeEngine: pki.dbEngine,
        configuredClient: pki.dbClientConfigured,
        notice: pki.dbConnectionNotice,
      },
      pki: {
        keyId: pki.id,
        curve: pki.curve,
        certificateFingerprint: pki.certificateFingerprint,
      },
    });
  });

  // 2. PKI Public Key & Scanner Authentication (Módulo 1 -> Módulo 5 & 6)
  app.get('/api/pki/public-key', (req, res) => {
    const pki = db.getPkiInfo();
    res.json({
      keyId: pki.id,
      curve: pki.curve,
      publicKeyJwk: pki.publicKeyJwk,
      publicKeyPem: pki.publicKeyPem,
      certificateFingerprint: pki.certificateFingerprint,
    });
  });

  // Endpoints de integración directa con la Wallet del Módulo 5 ({ tickets, publicKeyJwk })
  app.get('/api/wallet/export', (req, res) => {
    res.json(db.exportForModule5Wallet());
  });

  app.post('/api/wallet/sync', async (req, res) => {
    try {
      const { tickets, publicKeyJwk } = req.body || {};
      if (!Array.isArray(tickets) || tickets.length === 0) {
        return res.status(400).json({ error: 'Se requiere un arreglo tickets[] no vacío' });
      }
      const syncedIds = await db.syncExternalWalletBundle({ tickets, publicKeyJwk });
      const stats = getAuditoriumStatsAndAuditSummary();
      void emitPrivate('stats:updated', stats);
      res.json({
        ok: true,
        syncedTickets: syncedIds,
        message: `${syncedIds.length} boleto(s) sincronizados con el Módulo 6`,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // Integración general (M1): sesiones revocadas por M1 (cuenta, rol o escáner) se avisan por WebSocket
  authService.onSessionRevoked(notifyRevocation);

  // Modo de autenticación: M1 (correo/contraseña de M1, rol staff|admin) o demo local (PBKDF2 + PIN)
  app.get('/api/auth/config', (req, res) => res.json(authService.config()));

  // Inicio de sesión de operadores. Con M1_BASE_URL la contraseña la verifica M1 (JWT ES256 + JWKS);
  // sin ella, operadores locales (PBKDF2-HMAC-SHA512 + PIN 2FA). Siempre: JWT ES256 de M6 + sesión única.
  app.post('/api/auth/login', async (req, res) => {
    const body = req.body || {};
    const authResult = await authService.login({
      username: body.username || body.email,
      password: body.password,
      pin: body.pin,
      gateId: body.gateId,
      scannerId: body.scannerId,
      forceRelease: Boolean(body.forceRelease),
      deviceCertificatePem: body.deviceCertificatePem,
      challengeId: body.challengeId,
      deviceSignature: body.deviceSignature,
    });

    if (!authResult.ok) {
      return res.status(authResult.status || 401).json({
        ok: false,
        code: authResult.code || 'AUTH_FAILED',
        activeSession: authResult.activeSession || null,
        error: authResult.error,
      });
    }

    const { revokedSession, ...publicResult } = authResult;
    if (revokedSession?.jti) {
      notifyRevocation({
        revokedJti: revokedSession.jti,
        operatorId: revokedSession.operatorId,
        newScannerId: authResult.operator.scannerId,
      });
    }

    res.json(publicResult);
  });

  // Escáner enrolado en M1: reto de un solo uso que el dispositivo firma con su llave P-256
  app.post('/api/auth/device/challenge', (req, res) => {
    const challenge = authService.createDeviceChallenge();
    res.status(challenge.ok ? 200 : challenge.status).json(challenge);
  });

  // Enrolamiento del escáner: { code (de M1 /devices/enrollment-codes), csrPem } -> certificado de M1
  app.post('/api/auth/device/enroll', async (req, res) => {
    const { code, csrPem } = req.body || {};
    const result = await authService.enrollDevice({ code, csrPem });
    res.status(result.status).json(result);
  });

  // Consulta si un usuario/operador ya tiene sesión activa en otro dispositivo
  app.get('/api/auth/session-status/:username', (req, res) => {
    const status = authService.sessionStatus(req.params.username, req.query.scannerId);
    res.json({
      ok: true,
      loggedIn: status.loggedIn,
      sameDevice: status.sameDevice || false,
      activeSession: status.session,
    });
  });

  app.get('/api/auth/me', async (req, res) => {
    const verification = await authService.verifyOperatorRequest(req.headers.authorization);
    if (!verification.valid) {
      return res.status(401).json({ ok: false, error: verification.reason });
    }
    res.json({ ok: true, session: verification.payload });
  });

  app.post('/api/auth/logout', (req, res) => {
    const session = authService.verifySessionToken(req.headers.authorization);
    authService.revokeSessionToken(req.headers.authorization);
    if (session.valid) notifyRevocation({ revokedJti: session.payload.jti });
    res.json({ ok: true, message: 'Sesión revocada criptográficamente' });
  });

  app.post('/api/pki/scanner-session', (req, res) => {
    // Con sesión de operador obligatoria (M1) no se emiten JWT de escáner sin operador autenticado.
    if (authService.requiresOperatorSession()) {
      return res.status(410).json({
        ok: false,
        code: 'USE_OPERATOR_LOGIN',
        error: 'Deshabilitado: los escáneres obtienen su sesión con POST /api/auth/login (cuenta staff/admin de M1).',
      });
    }
    const { gateId = 'PUERTA-NORTE-01', scannerId = 'SCANNER-EXPO-01', operator = 'Operador de Puerta' } =
      req.body || {};
    const token = signScannerJwt(
      { gateId, scannerId, operator, role: 'DOOR_VALIDATOR' },
      db.state.pkiKey.privateKeyPem
    );
    res.json({
      ok: true,
      gateId,
      scannerId,
      operator,
      jwtToken: token,
      signedWith: 'ECDSA secp256r1 (ES256)',
    });
  });

  // 3. Tickets Management & Simulation (Módulo 4 -> Módulo 6)
  app.get('/api/tickets', (req, res) => {
    const tickets = db.getAllTickets().map((t) => ({
      ticketId: t.ticketId,
      eventId: t.eventId,
      section: t.section,
      row: t.row,
      seat: t.seat,
      buyerName: t.buyerName,
      buyerEmail: t.buyerEmail,
      buyerHash: t.buyerHash,
      ecdsaSignature: t.ecdsaSignature,
      status: t.status,
      usedAt: t.usedAt,
      usedGate: t.usedGate,
      issuedAt: t.issuedAt,
    }));
    res.json({ tickets });
  });

  app.post('/api/tickets', async (req, res) => {
    try {
      const { buyerName, buyerEmail, section, row, seat } = req.body || {};
      if (!buyerName) {
        return res.status(400).json({ error: 'buyerName es obligatorio' });
      }
      const newTicket = await db.createTicket({ buyerName, buyerEmail, section, row, seat });
      const stats = getAuditoriumStatsAndAuditSummary();
      void emitPrivate('stats:updated', stats);
      res.status(201).json({ ticket: newTicket });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/tickets/:ticketId/reset', async (req, res) => {
    try {
      const updated = await db.resetTicketStatus(req.params.ticketId);
      if (!updated) {
        return res.status(404).json({ error: 'Boleto no encontrado' });
      }
      clearBurstCache();
      const stats = getAuditoriumStatsAndAuditSummary();
      void emitPrivate('stats:updated', stats);
      res.json({ ok: true, ticket: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/tickets/reset-all', async (req, res) => {
    try {
      await db.resetAllTickets();
      clearBurstCache();
      const stats = getAuditoriumStatsAndAuditSummary();
      void emitPrivate('stats:updated', stats);
      res.json({ ok: true, message: 'Todos los boletos han sido restaurados al estado ISSUED' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 4. Dynamic QR Generator / Simulator (Módulo 5 -> Módulo 6)
  // Modos soportados: VALID | REPLAY | FAKE_SIGNATURE | FAKE_HMAC
  app.get('/api/simulator/qr/:ticketId', async (req, res) => {
    try {
      const mode = (req.query.mode || 'VALID').toUpperCase();
      const qrBundle = await buildDynamicQrForTicket(req.params.ticketId, mode);
      res.json(qrBundle);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  // 5. Door Access Validator Endpoint (Módulo 6 Core - Respuesta en sub-segundo)
  app.post('/api/access/validate', async (req, res) => {
    try {
      const { qrData, gateId, scannerId } = req.body || {};

      // Sesión del operador (JWT ES256 de M6). Obligatoria con M1 (o M6_REQUIRE_OPERATOR_SESSION=true);
      // en modo demo sin M1 solo se verifica si el escáner la envía, como antes.
      let verifiedScannerId = scannerId;
      let verifiedGateId = gateId;
      if (!req.headers.authorization && authService.requiresOperatorSession()) {
        return res.status(401).json({
          status: 'FAKE',
          title: 'SESIÓN DE ESCÁNER REQUERIDA',
          message: 'Inicia sesión como operador (POST /api/auth/login) y envía Authorization: Bearer <jwtToken>.',
        });
      }
      if (req.headers.authorization) {
        const tokenCheck = await authService.verifyOperatorRequest(req.headers.authorization);
        if (!tokenCheck.valid) {
          return res.status(401).json({
            status: 'FAKE',
            title: 'SESIÓN DE ESCÁNER NO AUTORIZADA',
            message: tokenCheck.reason,
          });
        }
        verifiedGateId = gateId || tokenCheck.payload.gateId;
        // Con M1 el escáner es el de la sesión (o el dispositivo enrolado), no el que diga el cuerpo.
        const sessionScanner =
          tokenCheck.payload.authSource === 'M1'
            ? tokenCheck.payload.scannerId
            : scannerId || tokenCheck.payload.scannerId;
        // audit_ledger.scanner_id es VARCHAR(64): con M1 el operador va como los 8 primeros caracteres de su sub.
        const operatorLabel =
          tokenCheck.payload.authSource === 'M1'
            ? `m1:${String(tokenCheck.payload.operatorId).slice(0, 8)}`
            : tokenCheck.payload.operatorId;
        verifiedScannerId = `${operatorLabel}@${sessionScanner}`.slice(0, 64);
      }

      if (!qrData) {
        return res.status(400).json({ error: 'Se requiere qrData para validar el acceso' });
      }

      const result = await validateAccessQr({
        qrData,
        gateId: verifiedGateId,
        scannerId: verifiedScannerId,
      });
      const stats = getAuditoriumStatsAndAuditSummary();

      // Emitir eventos en tiempo real a todos los paneles de auditoría y apps móviles
      void emitPrivate('audit:new_scan', result);
      void emitPrivate('stats:updated', stats);

      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 6. Real-Time Audit Ledger & Auditorium Occupancy Dashboard (Módulo 6)
  app.get('/api/audit/dashboard', (req, res) => {
    const dashboard = getAuditoriumStatsAndAuditSummary();
    res.json(dashboard);
  });

  app.get('/api/audit/verify-chain', (req, res) => {
    const rawLedger = db.getRawLedgerChronological();
    const verification = verifyAuditHashChain(rawLedger);
    res.json(verification);
  });

  io.on('connection', (socket) => {
    socket.emit('stats:updated', getAuditoriumStatsAndAuditSummary());
    const expiresIn = Math.max(0, socket.data.session.exp * 1000 - Date.now());
    const expiration = setTimeout(() => revokeSocket(socket), Math.min(expiresIn, 2147483647));
    const recheck = setInterval(async () => {
      try { if (!(await verifyPanelSession(socket.data.authorization)).valid) revokeSocket(socket); }
      catch { revokeSocket(socket); }
    }, 30000);
    socket.on('disconnect', () => { clearTimeout(expiration); clearInterval(recheck); });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log('======================================================================');
    console.log('  MÓDULO 6: CONTROL DE ACCESO EN PUERTAS & LIBRO MAYOR DE AUDITORÍA');
    console.log('======================================================================');
    console.log(`  Panel Web & Simulador QR (PC): http://localhost:${PORT}`);
    console.log(`  API para App Móvil Expo (LAN): http://${lanIp}:${PORT}`);
    console.log(`  Curva PKI Activa:              ECDSA secp256r1 (prime256v1)`);
    console.log(`  Rotación QR Dinámico HMAC:     Cada ${TOTP_WINDOW_SECONDS} segundos`);
    console.log('======================================================================');
  });
}

startServer().catch((err) => {
  console.error('Error fatal al iniciar el servidor:', err);
  process.exit(1);
});
