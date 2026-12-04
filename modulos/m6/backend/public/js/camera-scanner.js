/* Lector de los QR compactos de M5. La imagen nunca sale del navegador. */
(() => {
  'use strict';
  const byId = (id) => document.getElementById(id);
  const video = byId('cameraVideo');
  const viewport = byId('cameraViewport');
  const status = byId('cameraStatus');
  const startButton = byId('cameraStart');
  const stopButton = byId('cameraStop');
  const nextButton = byId('cameraNext');
  const cameraSelect = byId('cameraSelect');
  const cameraRefresh = byId('cameraRefresh');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let stream = null;
  let timer = null;
  let generation = 0;
  let requesting = false;
  let paused = false;
  let validating = false;
  let validation = null;
  let lastRead = null;
  let inventoryRevision = 0;

  function message(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
    status.dataset.result = '';
  }

  function availabilityError() {
    if (!window.isSecureContext) return 'Para usar la cámara abre el validador con HTTPS o desde localhost en esta computadora.';
    if (!navigator.mediaDevices?.getUserMedia) return 'Este navegador no permite usar la cámara. Abre el validador en un navegador actualizado con acceso a la cámara.';
    if (typeof window.jsQR !== 'function' || !context) return 'No se pudo cargar el lector QR. Recarga esta página.';
    return null;
  }

  function renderControls() {
    const allowed = M6Auth.canValidate();
    startButton.hidden = Boolean(stream) || requesting;
    startButton.disabled = !allowed || Boolean(availabilityError());
    stopButton.hidden = !stream && !requesting;
    nextButton.hidden = !stream || !paused;
    nextButton.disabled = validating || requesting || !allowed;
    cameraSelect.disabled = !allowed || requesting || validating;
    cameraRefresh.disabled = !allowed || requesting || validating || Boolean(availabilityError());
    viewport.hidden = !stream;
    byId('cameraPlaceholder').hidden = Boolean(stream);
  }

  function stopCamera(text = 'Cámara apagada.') {
    generation++;
    clearTimeout(timer);
    validation?.abort();
    validation = null;
    if (stream) stream.getTracks().forEach((track) => track.stop());
    stream = null;
    video.srcObject = null;
    requesting = false;
    validating = false;
    paused = false;
    renderControls();
    message(text);
  }

  async function listCameras(activeStream, attempt) {
    if (!navigator.mediaDevices?.enumerateDevices) return null;
    const revision = ++inventoryRevision;
    let devices;
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return null; }
    if (attempt !== generation || revision !== inventoryRevision) return null;
    const activeId = activeStream?.getVideoTracks()[0]?.getSettings?.().deviceId;
    const selected = cameraSelect.value || activeId || '';
    cameraSelect.replaceChildren(new Option('Cámara automática', ''));
    const cameras = devices.filter((device) => device.kind === 'videoinput' && device.deviceId);
    cameras.forEach((device, index) => {
      cameraSelect.add(new Option(device.label || `Cámara ${index + 1}`, device.deviceId));
    });
    if (selected && !cameras.some((device) => device.deviceId === selected)) {
      const missing = new Option('Cámara no disponible · elige otra', selected); missing.disabled = true; cameraSelect.add(missing);
    }
    cameraSelect.value = selected;
    byId('cameraInfo').textContent = cameras.length ? `${cameras.length} cámara(s) disponible(s). Puedes elegir una integrada o externa.` : 'No se detectaron cámaras autorizadas. Pulsa «Detectar cámaras» y concede el permiso.';
    return cameras;
  }

  async function detectCameras() {
    if (!M6Auth.canValidate() || requesting || validating || availabilityError()) return;
    const attempt = generation;
    let probe;
    requesting = true; renderControls();
    try {
      if (!stream) probe = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' } } });
      if (attempt !== generation || !M6Auth.canValidate() || document.hidden) return;
      await listCameras(stream, attempt);
    } catch (error) { if (attempt === generation) message(cameraError(error), true); }
    finally {
      probe?.getTracks().forEach((track) => track.stop());
      if (attempt === generation) { requesting = false; renderControls(); }
    }
  }

  function cameraError(error) {
    switch (error.name) {
      case 'NotAllowedError':
      case 'SecurityError': return 'No se permitió usar la cámara. Habilita el permiso de cámara para este sitio y pulsa «Activar cámara».';
      case 'NotFoundError': return 'No se encontró una cámara. Conecta una cámara y vuelve a intentarlo.';
      case 'NotReadableError': return 'No se pudo abrir la cámara. Cierra otras aplicaciones que la estén usando y vuelve a intentarlo.';
      case 'OverconstrainedError': return 'Esta cámara ya no está disponible. Elige otra cámara y vuelve a intentarlo.';
      default: return 'No se pudo iniciar la cámara. Revisa la conexión y los permisos del navegador.';
    }
  }

  async function startCamera({ preservePause = false } = {}) {
    if (!M6Auth.canValidate()) { message('Inicia sesión como operador para activar la cámara.', true); return; }
    const unavailable = availabilityError();
    if (unavailable) { message(unavailable, true); return; }
    const wasPaused = preservePause && paused;
    stopCamera('Solicitando permiso de cámara…');
    paused = wasPaused;
    const attempt = generation;
    requesting = true;
    renderControls();
    try {
      const acquired = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          ...(cameraSelect.value ? { deviceId: { exact: cameraSelect.value } } : { facingMode: { ideal: 'environment' } }),
          width: { ideal: 1280 }, height: { ideal: 720 },
        },
      });
      // El permiso puede llegar después de cerrar sesión, cambiar de pestaña o apagar el lector.
      if (attempt !== generation || !M6Auth.canValidate() || document.hidden) {
        acquired.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = acquired;
      acquired.getVideoTracks().forEach((track) => track.addEventListener('ended', () => {
        if (attempt === generation) stopCamera('La cámara se desconectó. Conéctala y vuelve a activarla.');
      }, { once: true }));
      video.srcObject = acquired;
      viewport.hidden = false;
      await video.play();
      if (attempt !== generation) return;
      requesting = false;
      renderControls();
      message(wasPaused ? 'Cámara cambiada. Pulsa «Escanear siguiente» para continuar.' : 'Cámara activa. Encuadra el QR que el cliente muestra en la Wallet.');
      schedule(attempt);
      await listCameras(acquired, attempt);
    } catch (error) {
      if (attempt !== generation) return;
      stopCamera();
      message(cameraError(error), true);
    }
  }

  function schedule(attempt) {
    clearTimeout(timer);
    if (attempt === generation && stream && !paused) timer = setTimeout(() => readFrame(attempt), 160);
  }

  async function readFrame(attempt) {
    if (attempt !== generation || !stream || paused) return;
    if (!M6Auth.canValidate()) { stopCamera('Inicia sesión como operador para continuar.'); return; }
    try {
      if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      const qr = window.jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'attemptBoth' });
      if (!qr?.data) return;
      const text = qr.data.trim();
      if (!/^[^.\s]{1,128}\.\d{1,16}\.[A-Za-z0-9_-]{1,128}$/.test(text)) {
        message('Este QR no corresponde al boleto de la Wallet. Pide al cliente que abra su boleto.', true);
        return;
      }
      // M6 conserva la respuesta de una ráfaga durante 1.5 s. Una nueva lectura explícita del
      // mismo QR debe consultar el estado actual, en lugar de repetir un VALID de esa caché.
      if (lastRead?.text === text && Date.now() - lastRead.finishedAt < 1600) return;
      paused = true;
      validating = true;
      renderControls();
      message('Código leído. Validando el acceso…');
      const controller = new AbortController();
      validation = controller;
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const result = await validateQrFromWeb(text, { signal: controller.signal });
        if (attempt !== generation) return;
        const outcome = plainScanResult(result);
        message(`${outcome.title}. ${outcome.msg} Pulsa «Escanear siguiente» para continuar.`);
        status.dataset.result = result.status;
      } catch (error) {
        if (attempt !== generation) return;
        message(error.name === 'AbortError'
          ? 'El servidor tardó en responder. Comprueba la conexión y vuelve a escanear para confirmar el estado del boleto.'
          : error instanceof TypeError || error instanceof SyntaxError
            ? 'No se pudo contactar al validador. Comprueba la conexión y vuelve a escanear.'
            : error.message, true);
      } finally {
        clearTimeout(timeout);
        lastRead = { text, finishedAt: Date.now() };
        if (attempt === generation) {
          validating = false;
          validation = null;
          renderControls();
        }
      }
    } catch {
      stopCamera();
      message('No se pudo leer la imagen de la cámara. Vuelve a activarla.', true);
    } finally {
      schedule(attempt);
    }
  }

  function refreshSession() {
    if (!M6Auth.canValidate()) stopCamera('Inicia sesión como operador para activar la cámara.');
    else {
      renderControls();
      void listCameras(stream, generation);
      if (!stream && !requesting) message(availabilityError() || 'Activa la cámara para leer el QR del cliente.', Boolean(availabilityError()));
    }
  }

  startButton.addEventListener('click', () => startCamera());
  cameraRefresh.addEventListener('click', detectCameras);
  stopButton.addEventListener('click', () => stopCamera());
  nextButton.addEventListener('click', () => {
    if (!stream || validating || !M6Auth.canValidate()) return;
    paused = false;
    renderControls();
    message('Listo para el siguiente boleto. Encuadra el QR de la Wallet.');
    schedule(generation);
  });
  cameraSelect.addEventListener('change', () => { if (stream || requesting) startCamera({ preservePause: true }); });
  navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
    if (!M6Auth.canValidate()) return;
    const attempt = generation, activeId = stream?.getVideoTracks()[0]?.getSettings?.().deviceId;
    const cameras = await listCameras(stream, attempt);
    if (attempt === generation && stream && cameras && activeId && !cameras.some((camera) => camera.deviceId === activeId)) stopCamera('La cámara seleccionada se desconectó. Elige otra cámara y vuelve a activarla.');
  });
  window.addEventListener('m6:session-changed', refreshSession);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera('Cámara apagada al salir de la página. Vuelve a activarla para continuar.'); });
  window.addEventListener('pagehide', () => stopCamera());
  document.querySelectorAll('[data-tab]').forEach((tab) => tab.addEventListener('click', () => {
    if (tab.dataset.tab !== 'lector') stopCamera('Cámara apagada. Vuelve a activarla para continuar.');
  }));
  refreshSession();
})();
