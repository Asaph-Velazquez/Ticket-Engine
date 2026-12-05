// Configuración de la Wallet (M5) dentro del sistema integrado: M1 y M4 en el mismo origen.
window.WALLET_ENV = {
  authBaseUrl: window.location.origin,
  authSimulado: false,
  m4BaseUrl: window.location.origin + '/m4',
  seedDemo: false,
  // Ancla de confianza: huella SHA-256 de la raíz de la PKI de M1 (la imprime m4-pki-enroll).
  // Con este valor la Wallet solo acepta la llave de M4 si su certificado encadena hasta esa raíz.
  // Si se borra el volumen de M1 (nueva raíz), hay que actualizarla.
  pkiRootSha256: '80969cf8b13a330b84bde233bee5f9fec584362e1513dde0ef5f44d315ff2686',
};
