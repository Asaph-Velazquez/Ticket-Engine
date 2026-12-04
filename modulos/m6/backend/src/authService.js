const crypto = require('crypto');
const db = require('./db');
const {
  PBKDF2_ITERATIONS,
  hashPasswordPbkdf2,
  verifyPasswordPbkdf2,
  signScannerJwt,
  verifyScannerJwt,
} = require('./cryptoEngine');

const m1 = require('./m1Client');

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 60 * 1000; // 60 segundos de bloqueo anti-fuerza bruta
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const DEVICE_LOGIN_PREFIX = 'm6-device-login-v1';

function envFlag(name, fallback) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'si', 'sí'].includes(v)) return true;
  if (['0', 'false', 'no'].includes(v)) return false;
  return fallback;
}

class ScannerAuthService {
  constructor() {
    this.operators = [];
    this.failedAttempts = new Map(); // key -> { count, lockedUntil }
    this.revokedTokens = new Set(); // jti revocados al cerrar sesión
    this.activeSessions = new Map(); // operatorId -> { operatorId, name, jti, scannerId, gateId, loginAtIso, expiresAtSec }
    // Integración con M1: datos privados por jti (refresh token de M1, nunca salen en respuestas)
    this.m1Sessions = new Map(); // jti -> { refreshToken, accessToken, lastCheckMs, inflight }
    this.challenges = new Map(); // challengeId -> { nonce, expiresAtMs }
    this.revocationListener = null;
    this.initialized = false;
  }

  /** Modo de autenticación activo (lo consultan los clientes en GET /api/auth/config). */
  isM1Enabled() {
    return m1.isEnabled();
  }

  /** /api/access/validate exige sesión de operador: siempre con M1; opcional en modo demo. */
  requiresOperatorSession() {
    return envFlag('M6_REQUIRE_OPERATOR_SESSION', m1.isEnabled());
  }

  /** Exige un escáner enrolado en M1 (certificado de dispositivo + prueba de posesión) al iniciar sesión. */
  requiresEnrolledDevice() {
    return m1.isEnabled() && envFlag('M6_REQUIRE_DEVICE', false);
  }

  m1RecheckMs() {
    return Math.max(30, parseInt(process.env.M1_SESSION_RECHECK_SECONDS || '300', 10)) * 1000;
  }

  onSessionRevoked(listener) {
    this.revocationListener = listener;
  }

  config() {
    const viaM1 = m1.isEnabled();
    return {
      ok: true,
      identityProvider: viaM1 ? 'M1' : 'LOCAL_DEMO',
      pinRequired: !viaM1,
      operatorSessionRequired: this.requiresOperatorSession(),
      deviceRequired: this.requiresEnrolledDevice(),
      deviceEnrollmentAvailable: viaM1,
      allowedRoles: viaM1 ? m1.status().allowedRoles : ['DOOR_VALIDATOR'],
      deviceLoginMessageFormat: `${DEVICE_LOGIN_PREFIX}|<nonce>|<correo en minúsculas>`,
    };
  }

  init() {
    if (this.initialized) return;
    if (m1.isEnabled()) {
      const s = m1.status();
      console.log(
        `[M1] Operadores autenticados por M1 (${s.baseUrl}); roles: ${s.allowedRoles.join(', ')}; ` +
          `sesión obligatoria en /api/access/validate: ${this.requiresOperatorSession()}; ` +
          `escáner enrolado obligatorio: ${this.requiresEnrolledDevice()}.`
      );
      m1.refreshJwks().catch((err) => console.warn(`[M1] JWKS aún no disponible: ${err.message}`));
    } else {
      console.log('[M1] Sin M1_BASE_URL: modo demo con los operadores locales de M6.');
    }
    // Pre-hashear credenciales de personal de acceso con PBKDF2-HMAC-SHA512 (210,000 iteraciones) y salts únicos
    const op1Pass = hashPasswordPbkdf2('Ticketmaster#2026');
    const op1Pin = hashPasswordPbkdf2('2026');

    const op2Pass = hashPasswordPbkdf2('AccesoVIP#2026');
    const op2Pin = hashPasswordPbkdf2('2026');

    this.operators = [
      {
        operatorId: 'STAFF-01',
        email: 'operador@ticketmaster.mx',
        name: 'Carlos Mendoza',
        badgeRole: 'Supervisor de Puertas',
        role: 'DOOR_VALIDATOR',
        passwordSalt: op1Pass.saltHex,
        passwordHash: op1Pass.hashHex,
        pinSalt: op1Pin.saltHex,
        pinHash: op1Pin.hashHex,
        hashAlgorithm: op1Pass.algorithm,
      },
      {
        operatorId: 'STAFF-VIP',
        email: 'vip@ticketmaster.mx',
        name: 'Elena Torres',
        badgeRole: 'Control Acceso VIP',
        role: 'DOOR_VALIDATOR',
        passwordSalt: op2Pass.saltHex,
        passwordHash: op2Pass.hashHex,
        pinSalt: op2Pin.saltHex,
        pinHash: op2Pin.hashHex,
        hashAlgorithm: op2Pass.algorithm,
      },
    ];
    this.initialized = true;
  }

  findOperator(usernameOrId) {
    this.init();
    const clean = String(usernameOrId || '').trim().toLowerCase();
    return (
      this.operators.find(
        (op) => op.email.toLowerCase() === clean || op.operatorId.toLowerCase() === clean
      ) || null
    );
  }

  /**
   * Valida si el operador ya tiene una sesión activa en algún dispositivo.
   * Si existe una sesión activa y no ha expirado ni ha sido revocada, devuelve loggedIn: true
   * junto con los metadatos del dispositivo actual (scannerId, gateId, loginAtIso).
   */
  isOperatorAlreadyLoggedIn(usernameOrId, requestingScannerId = null) {
    const operator = this.findOperator(usernameOrId);
    if (!operator) {
      return { loggedIn: false, operator: null, session: null };
    }

    const activeSession = this.activeSessions.get(operator.operatorId);
    if (!activeSession) {
      return { loggedIn: false, operator, session: null };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const isExpired = activeSession.expiresAtSec && nowSec > activeSession.expiresAtSec;
    const isRevoked = activeSession.jti && this.revokedTokens.has(activeSession.jti);

    if (isExpired || isRevoked) {
      this.activeSessions.delete(operator.operatorId);
      return { loggedIn: false, operator, session: null };
    }

    const sameDevice =
      Boolean(requestingScannerId) && activeSession.scannerId === requestingScannerId;

    return {
      loggedIn: true,
      sameDevice,
      operator,
      session: activeSession,
    };
  }

  checkLockout(identifier) {
    const record = this.failedAttempts.get(identifier);
    if (!record) return { locked: false };
    if (record.lockedUntil && Date.now() < record.lockedUntil) {
      const remainingSec = Math.ceil((record.lockedUntil - Date.now()) / 1000);
      return {
        locked: true,
        remainingSec,
        reason: `Cuenta protegida temporalmente por múltiples intentos fallidos. Intenta de nuevo en ${remainingSec}s.`,
      };
    }
    if (record.lockedUntil && Date.now() >= record.lockedUntil) {
      this.failedAttempts.delete(identifier);
    }
    return { locked: false };
  }

  recordFailure(identifier) {
    const current = this.failedAttempts.get(identifier) || { count: 0, lockedUntil: null };
    current.count += 1;
    if (current.count >= MAX_FAILED_ATTEMPTS) {
      current.lockedUntil = Date.now() + LOCKOUT_DURATION_MS;
    }
    this.failedAttempts.set(identifier, current);
    return {
      attemptsRemaining: Math.max(0, MAX_FAILED_ATTEMPTS - current.count),
      locked: Boolean(current.lockedUntil),
    };
  }

  clearFailures(identifier) {
    this.failedAttempts.delete(identifier);
  }

  authenticateOperator({
    username,
    password,
    pin,
    gateId = 'PUERTA-NORTE-01',
    scannerId = 'IPHONE-IOS',
    forceRelease = false,
  }) {
    this.init();
    const startHr = process.hrtime.bigint();
    const cleanUser = String(username || '').trim().toLowerCase();

    const lockStatus = this.checkLockout(cleanUser);
    if (lockStatus.locked) {
      return {
        ok: false,
        status: 429,
        error: lockStatus.reason,
      };
    }

    const operator = this.findOperator(cleanUser);

    // Si el usuario no existe, realizamos un cálculo PBKDF2 dummy para evitar ataques de enumeración por tiempo (Timing Attack)
    if (!operator) {
      hashPasswordPbkdf2(String(password || 'dummy'));
      const failInfo = this.recordFailure(cleanUser);
      return {
        ok: false,
        status: 401,
        error: `Credenciales inválidas. Intentos restantes antes de bloqueo: ${failInfo.attemptsRemaining}.`,
      };
    }

    const isPasswordValid = verifyPasswordPbkdf2(
      String(password || ''),
      operator.passwordSalt,
      operator.passwordHash
    );
    const isPinValid = verifyPasswordPbkdf2(
      String(pin || ''),
      operator.pinSalt,
      operator.pinHash
    );

    if (!isPasswordValid || !isPinValid) {
      const failInfo = this.recordFailure(cleanUser);
      return {
        ok: false,
        status: 401,
        error: !isPasswordValid
          ? `Contraseña incorrecta. Intentos restantes: ${failInfo.attemptsRemaining}.`
          : `PIN de seguridad 2FA incorrecto. Intentos restantes: ${failInfo.attemptsRemaining}.`,
      };
    }

    this.clearFailures(cleanUser);

    // VALIDACIÓN DE SESIÓN ÚNICA POR DISPOSITIVO (Anti-Sesión Concurrente)
    const activeCheck = this.isOperatorAlreadyLoggedIn(operator.operatorId, scannerId);
    if (activeCheck.loggedIn && !forceRelease) {
      const s = activeCheck.session;
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_LOGGED_IN_OTHER_DEVICE',
        activeSession: s,
        error: `Sesión bloqueada: ${operator.name} (${operator.operatorId}) ya tiene una sesión activa en el dispositivo "${s.scannerId}" (${s.gateId}). Cierra sesión en ese dispositivo antes de ingresar en otro.`,
      };
    }

    // Si se solicitó liberar/revocar la sesión previa explícitamente (con contraseña y PIN 2FA válidos)
    if (activeCheck.loggedIn && forceRelease && activeCheck.session?.jti) {
      this.revokedTokens.add(activeCheck.session.jti);
      this.activeSessions.delete(operator.operatorId);
    }

    const jwtToken = signScannerJwt(
      {
        sub: operator.operatorId,
        operatorId: operator.operatorId,
        operatorName: operator.name,
        email: operator.email,
        badgeRole: operator.badgeRole,
        role: operator.role,
        gateId,
        scannerId,
      },
      db.state.pkiKey.privateKeyPem
    );

    // Decodificar el payload firmado para registrar el JTI activo de este dispositivo
    const pki = db.getPkiInfo();
    const decoded = verifyScannerJwt(jwtToken, pki.publicKeyPem);
    const sessionRecord = {
      operatorId: operator.operatorId,
      name: operator.name,
      jti: decoded.payload?.jti,
      scannerId,
      gateId,
      loginAtIso: new Date().toISOString(),
      expiresAtSec: decoded.payload?.exp,
    };
    this.activeSessions.set(operator.operatorId, sessionRecord);

    const latencyMs = Number(Number(process.hrtime.bigint() - startHr) / 1e6).toFixed(2);

    return {
      ok: true,
      status: 200,
      operator: {
        operatorId: operator.operatorId,
        name: operator.name,
        email: operator.email,
        badgeRole: operator.badgeRole,
        gateId,
        scannerId,
      },
      security: {
        jwtToken,
        jti: sessionRecord.jti,
        expiresAt: new Date(sessionRecord.expiresAtSec * 1000).toISOString(),
        singleDeviceLockActive: true,
        tokenType: 'Bearer',
        signatureAlgorithm: 'ES256 (ECDSA secp256r1 / NIST P-256)',
        passwordKdf: `PBKDF2-HMAC-SHA512 (${PBKDF2_ITERATIONS.toLocaleString()} iteraciones + 128-bit Salt)`,
        twoFactorPinVerified: true,
        pkiCertificateFingerprint: pki.certificateFingerprint,
        authComputeMs: Number(latencyMs),
      },
    };
  }

  verifySessionToken(authHeader) {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return { valid: false, reason: 'Encabezado Authorization Bearer requerido' };
    }
    const token = authHeader.slice(7).trim();
    const pki = db.getPkiInfo();
    const verified = verifyScannerJwt(token, pki.publicKeyPem);
    if (!verified.valid) return verified;

    const { jti, operatorId } = verified.payload || {};
    if (jti && this.revokedTokens.has(jti)) {
      return { valid: false, reason: 'La sesión del operador fue revocada o cerrada' };
    }
    // Con sesión obligatoria no basta un JWT de escáner sin operador (p. ej. el de /api/pki/scanner-session)
    if (this.requiresOperatorSession() && (!operatorId || !jti)) {
      return { valid: false, reason: 'Se requiere la sesión de un operador (POST /api/auth/login)' };
    }
    if (m1.isEnabled() && verified.payload?.authSource !== 'M1') {
      return { valid: false, reason: 'La sesión no fue emitida con una cuenta de M1' };
    }

    // Verificar además que el token corresponda a la sesión única activa del operador
    if (operatorId) {
      const currentActive = this.activeSessions.get(operatorId);
      if (!currentActive || currentActive.jti !== jti) {
        return {
          valid: false,
          reason: 'Este dispositivo ya no posee la sesión activa del operador',
        };
      }
    }

    return verified;
  }

  revokeSessionToken(authHeader) {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
    const token = authHeader.slice(7).trim();
    const pki = db.getPkiInfo();
    const verified = verifyScannerJwt(token, pki.publicKeyPem);
    if (verified.valid && verified.payload) {
      const { jti, operatorId } = verified.payload;
      if (jti) this.revokedTokens.add(jti);
      if (operatorId) {
        const active = this.activeSessions.get(operatorId);
        if (active && active.jti === jti) {
          this.activeSessions.delete(operatorId);
        }
      }
      this.endM1Session(jti);
      return true;
    }
    return false;
  }

  // =============================================================================================
  // Integración con el Módulo 1 (cuentas, roles y escáneres enrolados)
  // =============================================================================================

  /** Punto de entrada único de POST /api/auth/login (M1 o demo local). */
  async login(params) {
    if (m1.isEnabled()) return this.authenticateWithM1(params);
    const prev = this.isOperatorAlreadyLoggedIn(params.username, params.scannerId);
    const result = this.authenticateOperator(params);
    if (result.ok && params.forceRelease && prev.loggedIn && prev.session?.jti) {
      result.revokedSession = prev.session;
    }
    return result;
  }

  /** Reto de un solo uso (2 min) que el escáner enrolado firma con su llave privada. */
  createDeviceChallenge() {
    const now = Date.now();
    for (const [id, c] of this.challenges) if (c.expiresAtMs < now) this.challenges.delete(id);
    if (this.challenges.size > 5000) {
      return { ok: false, status: 429, error: 'Demasiados retos pendientes; intenta más tarde.' };
    }
    const challengeId = crypto.randomUUID();
    const nonce = crypto.randomBytes(32).toString('base64url');
    const expiresAtMs = now + CHALLENGE_TTL_MS;
    this.challenges.set(challengeId, { nonce, expiresAtMs });
    return {
      ok: true,
      challengeId,
      nonce,
      expiresAt: new Date(expiresAtMs).toISOString(),
      sign: `${DEVICE_LOGIN_PREFIX}|${nonce}|<correo en minúsculas>`,
      algorithm: 'ES256 (ECDSA P-256 + SHA-256), firma P1363 (r||s) en base64url',
    };
  }

  consumeChallenge(challengeId) {
    const c = this.challenges.get(String(challengeId || ''));
    if (!c) return null;
    this.challenges.delete(String(challengeId));
    return c.expiresAtMs >= Date.now() ? c : null;
  }

  async verifyDeviceProof({ deviceCertificatePem, challengeId, deviceSignature }, email) {
    const challenge = this.consumeChallenge(challengeId);
    if (!challenge) {
      throw new m1.M1Error('Reto de dispositivo inválido, usado o expirado', { status: 401, code: 'DEVICE_INVALID' });
    }
    const device = await m1.verifyDeviceCertificate(deviceCertificatePem);
    const message = `${DEVICE_LOGIN_PREFIX}|${challenge.nonce}|${email}`;
    if (!m1.verifyDeviceSignature(device.cert, message, deviceSignature)) {
      throw new m1.M1Error('La firma del dispositivo no corresponde a su certificado', { status: 401, code: 'DEVICE_INVALID' });
    }
    return device;
  }

  getActiveSession(operatorId) {
    const s = this.activeSessions.get(operatorId);
    if (!s) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if ((s.expiresAtSec && nowSec > s.expiresAtSec) || (s.jti && this.revokedTokens.has(s.jti))) {
      this.activeSessions.delete(operatorId);
      this.endM1Session(s.jti);
      return null;
    }
    return s;
  }

  /**
   * Login con M1: la contraseña la verifica M1, M6 comprueba el JWT con el JWKS de M1 y el rol,
   * y emite su propia sesión de puerta (ES256, 8 h) ligada a puerta, escáner y, si lo hay,
   * al certificado de dispositivo de M1. El refresh token de M1 se guarda solo en memoria para
   * revalidar la cuenta cada M1_SESSION_RECHECK_SECONDS y cerrarla en M1 al salir.
   */
  async authenticateWithM1({
    username,
    password,
    gateId = 'PUERTA-NORTE-01',
    scannerId = 'IPHONE-IOS',
    forceRelease = false,
    deviceCertificatePem,
    challengeId,
    deviceSignature,
  }) {
    const startHr = process.hrtime.bigint();
    const email = String(username || '').trim().toLowerCase();
    if (!email || !password) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Correo y contraseña de M1 son obligatorios.' };
    }
    const lockStatus = this.checkLockout(email);
    if (lockStatus.locked) return { ok: false, status: 429, code: 'LOCKED', error: lockStatus.reason };

    const wantsDevice = Boolean(deviceCertificatePem || challengeId || deviceSignature);
    if (this.requiresEnrolledDevice() && !wantsDevice) {
      return {
        ok: false,
        status: 401,
        code: 'DEVICE_REQUIRED',
        error: 'Este validador exige un escáner enrolado en M1 (certificado de dispositivo y firma del reto).',
      };
    }

    let device = null;
    let pair;
    let claims;
    let profile = null;
    try {
      if (wantsDevice) device = await this.verifyDeviceProof({ deviceCertificatePem, challengeId, deviceSignature }, email);
      pair = await m1.login(email, password);
      claims = await m1.verifyAccessToken(pair.accessToken);
    } catch (err) {
      if (err.code === 'INVALID_CREDENTIALS') {
        const failInfo = this.recordFailure(email);
        return {
          ok: false,
          status: 401,
          code: 'AUTH_FAILED',
          error: `Correo o contraseña de M1 incorrectos. Intentos restantes antes de bloqueo: ${failInfo.attemptsRemaining}.`,
        };
      }
      return { ok: false, status: err.status || 502, code: err.code || 'M1_ERROR', error: err.message };
    }
    this.clearFailures(email);

    if (!m1.isRoleAllowed(claims.role)) {
      m1.logout(pair.accessToken, pair.refreshToken).catch(() => {});
      return {
        ok: false,
        status: 403,
        code: 'ROLE_NOT_ALLOWED',
        error: `La cuenta tiene rol "${claims.role}" en M1; el validador de puertas requiere ${m1.status().allowedRoles.join(' o ')}.`,
      };
    }
    try {
      profile = await m1.getMe(pair.accessToken);
    } catch {
      profile = null; // el nombre es solo informativo
    }

    const operatorId = claims.sub;
    const effectiveScannerId = device ? device.commonName : String(scannerId || 'SCANNER');
    const active = this.getActiveSession(operatorId);
    let revokedSession = null;
    if (active && !forceRelease) {
      m1.logout(pair.accessToken, pair.refreshToken).catch(() => {});
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_LOGGED_IN_OTHER_DEVICE',
        activeSession: active,
        error: `Sesión bloqueada: ${active.name} ya tiene una sesión activa en el dispositivo "${active.scannerId}" (${active.gateId}). Cierra sesión ahí o libérala con forceRelease.`,
      };
    }
    if (active && forceRelease) {
      this.revokedTokens.add(active.jti);
      this.activeSessions.delete(operatorId);
      this.endM1Session(active.jti);
      revokedSession = active;
    }

    const name = profile?.nombre || email;
    const badgeRole = claims.role === 'admin' ? 'Administrador (M1)' : 'Personal de acceso (M1)';
    const jwtToken = signScannerJwt(
      {
        sub: operatorId,
        operatorId,
        operatorName: name,
        email,
        badgeRole,
        role: 'DOOR_VALIDATOR',
        m1Role: claims.role,
        authSource: 'M1',
        gateId,
        scannerId: effectiveScannerId,
        ...(device ? { deviceId: device.deviceId, deviceSerial: device.serial } : {}),
      },
      db.state.pkiKey.privateKeyPem
    );
    const pki = db.getPkiInfo();
    const decoded = verifyScannerJwt(jwtToken, pki.publicKeyPem);
    const sessionRecord = {
      operatorId,
      name,
      jti: decoded.payload?.jti,
      scannerId: effectiveScannerId,
      gateId,
      deviceId: device?.deviceId || null,
      loginAtIso: new Date().toISOString(),
      expiresAtSec: decoded.payload?.exp,
    };
    this.activeSessions.set(operatorId, sessionRecord);
    this.m1Sessions.set(sessionRecord.jti, {
      email,
      refreshToken: pair.refreshToken,
      accessToken: pair.accessToken,
      lastCheckMs: Date.now(),
      inflight: null,
    });

    const latencyMs = Number(Number(process.hrtime.bigint() - startHr) / 1e6).toFixed(2);
    return {
      ok: true,
      status: 200,
      revokedSession,
      operator: { operatorId, name, email, badgeRole, m1Role: claims.role, gateId, scannerId: effectiveScannerId },
      security: {
        jwtToken,
        jti: sessionRecord.jti,
        expiresAt: new Date(sessionRecord.expiresAtSec * 1000).toISOString(),
        singleDeviceLockActive: true,
        tokenType: 'Bearer',
        signatureAlgorithm: 'ES256 (ECDSA secp256r1 / NIST P-256)',
        identityProvider: 'M1',
        passwordKdf: 'Verificada por M1 (/auth/login); M6 no almacena la contraseña',
        m1TokenVerified: 'JWT ES256 con el JWKS de M1 (iss, aud, exp, nbf, kid)',
        twoFactorPinVerified: false,
        deviceBinding: device
          ? { deviceId: device.deviceId, certSerial: device.serial, certNotAfter: device.notAfter, proofOfPossession: true }
          : null,
        m1RecheckSeconds: this.m1RecheckMs() / 1000,
        pkiCertificateFingerprint: pki.certificateFingerprint,
        authComputeMs: Number(latencyMs),
      },
    };
  }

  /** Revoca una sesión de M6 por decisión de M1 (cuenta desactivada, rol cambiado o escáner revocado). */
  revokeByM1(payload, reason) {
    const { jti, operatorId, scannerId } = payload || {};
    if (jti) this.revokedTokens.add(jti);
    const active = operatorId ? this.activeSessions.get(operatorId) : null;
    if (active && active.jti === jti) this.activeSessions.delete(operatorId);
    this.endM1Session(jti);
    console.warn(`[M1] Sesión ${jti} de ${operatorId} revocada: ${reason}`);
    if (this.revocationListener) {
      try {
        this.revocationListener({ revokedJti: jti, operatorId, newScannerId: null, scannerId, reason });
      } catch {
        /* el aviso por WebSocket es opcional */
      }
    }
  }

  /** Cierra la familia del refresh token en M1 (sin bloquear al llamador). */
  endM1Session(jti) {
    const entry = jti ? this.m1Sessions.get(jti) : null;
    if (!entry) return;
    this.m1Sessions.delete(jti);
    (async () => {
      const pair = await m1.refresh(entry.refreshToken); // access token vigente para /auth/logout
      await m1.logout(pair.accessToken, pair.refreshToken);
    })().catch(() => {
      /* si M1 ya la revocó o no responde, el refresh token caduca solo */
    });
  }

  async recheckWithM1(payload) {
    const entry = this.m1Sessions.get(payload.jti);
    if (!entry) return { valid: false, reason: 'Sesión de M1 desconocida (¿reinicio del validador?)' };
    if (Date.now() - entry.lastCheckMs < this.m1RecheckMs()) return { valid: true };
    if (!entry.inflight) {
      entry.inflight = (async () => {
        try {
          const pair = await m1.refresh(entry.refreshToken);
          entry.refreshToken = pair.refreshToken;
          entry.accessToken = pair.accessToken;
          const claims = await m1.verifyAccessToken(pair.accessToken);
          entry.lastCheckMs = Date.now();
          if (claims.sub !== payload.operatorId) return { valid: false, reason: 'M1 devolvió otra identidad' };
          if (!m1.isRoleAllowed(claims.role)) {
            return { valid: false, reason: `El rol en M1 cambió a "${claims.role}"` };
          }
          return { valid: true };
        } catch (err) {
          if (err.status === 401) return { valid: false, reason: `M1 rechazó la sesión: ${err.message}` };
          // M1 caído: la puerta sigue operando con la última verificación; se reintenta en la siguiente lectura.
          console.warn(`[M1] No se pudo revalidar la sesión ${payload.jti}: ${err.message}`);
          return { valid: true, degraded: true };
        } finally {
          entry.inflight = null;
        }
      })();
    }
    return entry.inflight;
  }

  /**
   * Verificación completa de la sesión de un operador (la usan /api/access/validate y /api/auth/me):
   * firma ES256 de M6 + jti activo + (con M1) revalidación de la cuenta y CRL del escáner.
   */
  async verifyOperatorRequest(authHeader) {
    const verified = this.verifySessionToken(authHeader);
    if (!verified.valid || verified.payload?.authSource !== 'M1') return verified;
    const payload = verified.payload;

    if (payload.deviceSerial) {
      try {
        if (await m1.isSerialRevoked(payload.deviceSerial)) {
          this.revokeByM1(payload, 'escáner revocado en M1 (CRL)');
          return { valid: false, reason: 'El escáner fue revocado en M1' };
        }
      } catch (err) {
        console.warn(`[M1] CRL no disponible: ${err.message}`);
      }
    }
    const check = await this.recheckWithM1(payload);
    if (!check.valid) {
      this.revokeByM1(payload, check.reason);
      return { valid: false, reason: check.reason };
    }
    return verified;
  }

  /** Estado de sesión por correo/ID (sin datos sensibles). */
  sessionStatus(usernameOrId, scannerId) {
    if (!m1.isEnabled()) return this.isOperatorAlreadyLoggedIn(usernameOrId, scannerId);
    const clean = String(usernameOrId || '').trim().toLowerCase();
    let session = null;
    for (const s of this.activeSessions.values()) {
      const p = this.getActiveSession(s.operatorId);
      const email = p ? this.m1Sessions.get(p.jti)?.email : null;
      if (p && (p.operatorId.toLowerCase() === clean || email === clean)) session = p;
    }
    return {
      loggedIn: Boolean(session),
      sameDevice: Boolean(session && scannerId && session.scannerId === scannerId),
      session,
    };
  }

  /** Enrolamiento de un escáner en M1 (el escáner generó su par P-256 y su CSR). */
  async enrollDevice({ code, csrPem }) {
    if (!m1.isEnabled()) {
      return { ok: false, status: 503, code: 'M1_DISABLED', error: 'El enrolamiento de escáneres requiere M1_BASE_URL.' };
    }
    if (!code || !csrPem) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Se requieren code y csrPem.' };
    }
    try {
      const r = await m1.enrollDevice(String(code).trim(), String(csrPem));
      return {
        ok: true,
        status: 201,
        deviceId: r.device_id,
        name: r.nombre,
        certSerial: r.cert_serial,
        certificatePem: r.certificate_pem,
        caChainPem: r.ca_chain_pem,
        enrolledAt: r.enrolled_at,
      };
    } catch (err) {
      return { ok: false, status: err.status || 502, code: err.code || 'M1_ERROR', error: err.message };
    }
  }
}

module.exports = new ScannerAuthService();
