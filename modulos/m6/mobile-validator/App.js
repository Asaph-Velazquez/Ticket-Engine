import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AccessibilityInfo, Animated, AppState, Linking, Modal, Platform, Pressable, ScrollView, StatusBar, Text, TextInput, View, useColorScheme } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useCameraPermissions } from 'expo-camera';
import Constants from 'expo-constants';
import { useFonts } from 'expo-font';
import * as Haptics from 'expo-haptics';
import * as SystemUI from 'expo-system-ui';
import { io } from 'socket.io-client';
import { apiRequest, createScanGuard, normalizeServer, resultDetails, RESULTS } from './src/operator.mjs';
import { getTheme, ThemeContext, useTheme } from './src/theme';
import DeviceCamera, { discoverCameras, watchCameras } from './src/DeviceCamera';
import { AUTOMATIC_CAMERA } from './src/cameras.mjs';

const GATES = ['PUERTA-NORTE-01', 'TORNIQUETE-VIP-02', 'ACCESO-SUR-03', 'ACCESO-PALCOS-04'];
function defaultServer() {
  if (Platform.OS === 'web') return `${window.location.protocol}//${window.location.hostname}:4000`;
  const host = Constants.expoConfig?.hostUri?.split(':')[0];
  return host && !['localhost', '127.0.0.1'].includes(host) ? `http://${host}:4000` : '';
}
const when = (value) => value ? new Date(value).toLocaleString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'America/Mexico_City' }) : '';
/** @param {any} props */
function Button({ children, onPress, quiet, disabled, accessibilityLabel, ...props }) {
  const { s } = useTheme();
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel || children} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [s.button, quiet && s.quietButton, disabled && s.disabled, pressed && !disabled && s.pressed]} {...props}><Text style={[s.buttonText, quiet && s.quietText]}>{children}</Text></Pressable>;
}
/** @param {any} props */
function Field({ label, ...props }) {
  const { C, s } = useTheme();
  return <View style={s.field}><Text style={s.fieldLabel}>{label}</Text><TextInput accessibilityLabel={label} placeholderTextColor={C.placeholder} style={s.input} {...props} /></View>;
}
function Brand() {
  const { s } = useTheme();
  return <View style={s.brand}><View style={s.mark}><Text style={s.markText}>a↗</Text></View><View><Text style={s.wordmark}>AUDITORIO®</Text><Text style={s.brandSub}>PERSONAL DE ACCESO</Text></View></View>;
}
function Reticle({ animated, pulse }) {
  const { s } = useTheme();
  return <Animated.View pointerEvents="none" style={[s.reticle, animated && { opacity: pulse }]}>{['tl', 'tr', 'bl', 'br'].map((corner) => <View key={corner} style={[s.corner, s[corner]]} />)}<View style={s.reticleDot} /></Animated.View>;
}

function OperatorApp() {
  const { C, s, scheme } = useTheme();
  const [fontsLoaded, fontError] = useFonts({ Space: require('./assets/fonts/SpaceGrotesk.ttf'), DM: require('./assets/fonts/DMSans.ttf') });
  const [server, setServer] = useState(defaultServer), [address, setAddress] = useState(defaultServer);
  const [configOpen, setConfigOpen] = useState(false), [connection, setConnection] = useState('connecting');
  const [config, setConfig] = useState(null), [dashboard, setDashboard] = useState(null), [session, setSession] = useState(null);
  const sessionRef = useRef(null);
  const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [pin, setPin] = useState('');
  const [gate, setGate] = useState(GATES[0]);
  const [authBusy, setAuthBusy] = useState(false), [authError, setAuthError] = useState(''), [conflict, setConflict] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [cameraOn, setCameraOn] = useState(false), [cameraReady, setCameraReady] = useState(false), [cameraError, setCameraError] = useState('');
  const [torch, setTorch] = useState(false), [canTorch, setCanTorch] = useState(false);
  const [selectedCamera, setSelectedCamera] = useState(/** @type {any} */ (AUTOMATIC_CAMERA));
  const [cameras, setCameras] = useState(/** @type {any[]} */ ([]));
  const [cameraPickerOpen, setCameraPickerOpen] = useState(false), [cameraListing, setCameraListing] = useState(false);
  const [phase, setPhase] = useState('idle'), [result, setResult] = useState(null);
  const [expanded, setExpanded] = useState(false), [reduceMotion, setReduceMotion] = useState(false);
  const guard = useRef(createScanGuard());
  const scroll = useRef(null), scannerY = useRef(0);
  const scanState = useRef({ operational: false, cameraOn: false, cameraReady: false, phase: 'idle' });
  const generation = useRef(0), validation = useRef(null), nextTimer = useRef(null);
  const pulse = useRef(new Animated.Value(1)).current;
  const [scannerId] = useState(() => `EXPO-${Platform.OS.toUpperCase()}-${Math.random().toString(36).slice(2, 10).toUpperCase()}`);
  const access = dashboard?.accessControl, eventReady = !!dashboard && access?.ready !== false;
  const connected = connection === 'online', operational = !!session && connected && eventReady;
  const presentation = result ? resultDetails(result, scheme) : null;
  // Expo Camera puede conservar el callback de montaje: consulta siempre el estado vigente del lector.
  useEffect(() => { scanState.current = { operational: operational && !cameraPickerOpen, cameraOn, cameraReady, phase }; }, [operational, cameraOn, cameraReady, phase, cameraPickerOpen]);
  useEffect(() => {
    if (!session || !permission?.granted) return;
    let alive = true;
    const update = () => { void discoverCameras().then((devices) => { if (alive) setCameras(devices); }).catch(() => {}); };
    update(); const stop = watchCameras(update);
    return () => { alive = false; stop(); };
  }, [session, permission?.granted]);

  function endCamera() {
    generation.current++; validation.current?.abort(); validation.current = null;
    clearTimeout(nextTimer.current); setCameraOn(false); setCameraReady(false); setTorch(false); guard.current.reset();
    if (phase === 'checking') { guard.current.complete(); setResult({ status: 'UNCONFIRMED' }); setPhase('result'); }
    else if (phase === 'cooldown') setPhase('result');
  }
  const clearSession = useCallback((message = '') => {
    generation.current++; validation.current?.abort(); validation.current = null;
    clearTimeout(nextTimer.current); guard.current.reset(); sessionRef.current = null;
    setSession(null); setCameraOn(false); setCameraReady(false); setTorch(false); setCameraPickerOpen(false);
    setDashboard(null); setExpanded(false); setResult(null); setPhase('idle'); setPassword(''); setPin(''); setAuthError(message);
  }, []);

  const token = session?.security.jwtToken;
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    let socket;
    async function connect() {
      if (!server) { setConnection('offline'); return; }
      try {
        const [, auth] = await Promise.all(['/api/health', '/api/auth/config'].map((path) => apiRequest(server, path, { signal: controller.signal })));
        if (!alive) return;
        setConfig(auth); setConnection('online');
        if (!token) return;
        const dash = await apiRequest(server, '/api/audit/dashboard', { token, signal: controller.signal });
        if (!alive) return;
        setDashboard(dash);
        socket = io(server, { transports: ['websocket', 'polling'], auth: { authorization: `Bearer ${token}` } });
        socket.on('connect_error', (error) => { if (alive && error.data?.code === 'OPERATOR_SESSION_REQUIRED') clearSession('Tu sesión terminó. Vuelve a iniciar sesión.'); });
        socket.on('connect', () => { if (alive) setConnection('online'); });
        socket.on('disconnect', () => { if (alive) { setConnection('offline'); setCameraOn(false); setCameraReady(false); setTorch(false); } });
        socket.on('stats:updated', (data) => {
          if (!alive) return;
          setDashboard(data);
          if (data.accessControl?.ready === false) { setCameraOn(false); setTorch(false); }
        });
        socket.on('auth:session_revoked', (data) => {
          if (alive && data.revokedJti === sessionRef.current?.security.jti) {
            clearSession('Tu sesión se cerró. Vuelve a entrar con tu cuenta de personal.');
          }
        });
      } catch (error) { if (alive) { if (error.status === 401) clearSession('Tu sesión terminó. Vuelve a iniciar sesión.'); else setConnection('offline'); } }
    }
    void connect();
    return () => { alive = false; controller.abort(); socket?.disconnect(); };
  }, [server, token, clearSession]);
  useEffect(() => {
    if (!session?.security?.expiresAt) return;
    const timeout = setTimeout(() => clearSession('Tu sesión expiró. Vuelve a iniciar sesión.'), Math.min(Math.max(0, new Date(session.security.expiresAt).getTime() - Date.now()), 2147483647));
    return () => clearTimeout(timeout);
  }, [session, clearSession]);
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state !== 'active') {
        const pending = !!validation.current;
        generation.current++; validation.current?.abort(); validation.current = null; clearTimeout(nextTimer.current);
        setCameraOn(false); setCameraReady(false); setTorch(false); guard.current.reset();
        if (pending) { guard.current.complete(); setResult({ status: 'UNCONFIRMED' }); setPhase('result'); }
        else if (scanState.current.phase === 'cooldown') setPhase('result');
      }
    });
    return () => { listener.remove(); validation.current?.abort(); clearTimeout(nextTimer.current); };
  }, []);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled().then((value) => { if (alive) setReduceMotion(value); });
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => { alive = false; listener.remove(); };
  }, []);
  useEffect(() => {
    if (!cameraOn || phase !== 'scanning' || reduceMotion) return;
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 0.4, duration: 1100, useNativeDriver: true }),
      Animated.timing(pulse, { toValue: 1, duration: 1100, useNativeDriver: true }),
    ]));
    animation.start(); return () => { animation.stop(); pulse.setValue(1); };
  }, [cameraOn, phase, reduceMotion, pulse]);

  async function login(forceRelease = false) {
    if (authBusy) return;
    if (!email.trim() || !password || !gate.trim() || (config?.pinRequired && !pin)) { setAuthError('Completa tu correo, contraseña y puerta de acceso.'); return; }
    const version = generation.current;
    setAuthBusy(true); setAuthError(''); setConflict(false);
    try {
      const data = await apiRequest(server, '/api/auth/login', { body: { username: email.trim(), password, gateId: gate.trim(), scannerId, forceRelease, ...(config?.pinRequired ? { pin } : {}) } });
      if (version !== generation.current) return;
      if (!data.security?.jwtToken || !data.operator) throw new Error('El servidor no confirmó la sesión del operador.');
      sessionRef.current = data; setSession(data); setPassword(''); setPin(''); setResult(null); setPhase('idle'); guard.current.reset();
    } catch (error) {
      if (version !== generation.current) return;
      setAuthError(error.status ? error.message : 'No se pudo conectar. Comprueba que el teléfono y el servidor estén en la misma red.');
      setConflict(error.status === 409 && error.code === 'ALREADY_LOGGED_IN_OTHER_DEVICE');
    } finally { setAuthBusy(false); }
  }
  async function logout() {
    const token = sessionRef.current?.security.jwtToken; clearSession();
    if (token) await apiRequest(server, '/api/auth/logout', { token, body: {} }).catch(() => {});
  }
  async function startCamera() {
    if (!operational) return;
    const version = generation.current; setCameraError('');
    try {
      const allowed = permission?.granted ? permission : await requestPermission();
      if (version !== generation.current || !sessionRef.current) return;
      if (!allowed.granted) { setCameraError('Permite el uso de la cámara para leer los boletos de los clientes.'); return; }
      guard.current.reset(); setResult(null); setCameraReady(false); setPhase('scanning'); setCameraOn(true);
      scroll.current?.scrollTo({ y: Math.max(0, scannerY.current - 16), animated: !reduceMotion });
    } catch { setCameraError('No se pudo abrir la cámara. Revisa los permisos del teléfono.'); }
  }
  async function showCameras() {
    if (!operational || phase === 'checking' || phase === 'cooldown' || cameraListing) return;
    const version = generation.current; setCameraListing(true); setCameraError('');
    try {
      const allowed = permission?.granted ? permission : await requestPermission();
      if (version !== generation.current || !sessionRef.current) return;
      if (!allowed.granted) { setCameraError('Permite el acceso a la cámara para mostrar los dispositivos disponibles.'); return; }
      if (Platform.OS === 'web' || !cameraOn) setCameras(await discoverCameras());
      if (version === generation.current && sessionRef.current) setCameraPickerOpen(true);
    } catch { setCameraError('No se pudieron consultar las cámaras. Revisa los permisos y vuelve a intentar.'); }
    finally { setCameraListing(false); }
  }
  function chooseCamera(camera) {
    if (phase === 'checking' || phase === 'cooldown') return;
    if (selectedCamera.id !== camera.id) { setCameraReady(false); setTorch(false); setCanTorch(false); setCameraError(''); setSelectedCamera(camera); }
    setCameraPickerOpen(false);
  }
  async function readBarcode({ data }) {
    const current = sessionRef.current;
    const state = scanState.current;
    if (!data || !state.operational || !state.cameraOn || !state.cameraReady || state.phase !== 'scanning' || !current || !guard.current.begin()) return;
    const version = generation.current, controller = new AbortController(); validation.current = controller; setPhase('checking');
    try {
      const response = await apiRequest(server, '/api/access/validate', { token: current.security.jwtToken, signal: controller.signal, body: { qrData: data, gateId: current.operator.gateId, scannerId } });
      if (version !== generation.current) return;
      if (!RESULTS[response.status] || response.status === 'UNCONFIRMED') throw new Error('Respuesta sin resultado de validación.');
      guard.current.complete(); setResult(response); setPhase('result');
      if (Platform.OS !== 'web') void Haptics.notificationAsync(response.status === 'VALID' ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning).catch(() => {});
    } catch (error) {
      if (version !== generation.current) return;
      if (error.status === 401) { clearSession('Tu sesión terminó. Inicia sesión de nuevo para seguir validando.'); return; }
      guard.current.complete(); setResult({ status: 'UNCONFIRMED' }); setPhase('result');
    } finally { if (version === generation.current) validation.current = null; }
  }
  function nextTicket() {
    if (!operational || phase === 'checking' || phase === 'cooldown') return;
    setPhase('cooldown'); nextTimer.current = setTimeout(() => {
      guard.current.reset(); setResult(null); setPhase(cameraOn ? 'scanning' : 'idle');
      scroll.current?.scrollTo({ y: Math.max(0, scannerY.current - 16), animated: !reduceMotion });
    }, guard.current.nextDelay());
  }
  async function reconnect() {
    setAuthError(''); setConnection('connecting');
    try {
      const auth = await apiRequest(server, '/api/auth/config');
      const current = sessionRef.current;
      const dash = current ? await apiRequest(server, '/api/audit/dashboard', { token: current.security.jwtToken }) : null;
      if (current !== sessionRef.current) return;
      setConfig(auth); setDashboard(dash); setConnection('online');
    } catch (error) { if (error.status === 401) clearSession('Tu sesión terminó. Vuelve a iniciar sesión.'); else setConnection('offline'); }
  }
  async function saveAddress() {
    try {
      const normalized = normalizeServer(address); await logout(); setDashboard(null); setConfig(null);
      setServer(normalized); setConnection('connecting'); setConfigOpen(false);
      if (normalized === server) void reconnect();
    } catch (error) { setAuthError(error.message); }
  }

  if (!fontsLoaded && !fontError) return <SafeAreaView style={s.safe}><ActivityIndicator color={C.lime} accessibilityLabel="Cargando lector" /></SafeAreaView>;
  return <SafeAreaView style={s.safe} edges={['top', 'bottom']}><StatusBar barStyle={scheme === 'light' ? 'dark-content' : 'light-content'} />
    <ScrollView ref={scroll} contentContainerStyle={s.page} keyboardShouldPersistTaps="handled">
      <View style={s.header}><Brand /><Pressable accessibilityRole="button" accessibilityLabel="Configurar conexión" onPress={() => { if (cameraOn) endCamera(); setAddress(server); setConfigOpen(true); }} style={s.connectionPill}><View style={[s.dot, !connected && { backgroundColor: C.warningInk }]} /><Text style={s.small}>{connected ? 'En línea' : connection === 'connecting' ? 'Conectando' : 'Sin conexión'}</Text></Pressable></View>
      <View style={s.hero}><Text style={s.eyebrow}>M6 / CONTROL DE ACCESO</Text><Text style={[s.title, session && { fontSize: 30, lineHeight: 34, letterSpacing: -1 }]}>{session ? 'Control de acceso.' : 'La entrada\nempieza aquí.'}</Text><Text style={s.subtitle}>{session ? 'Lee el QR de la Wallet y espera la confirmación antes de permitir el paso.' : 'Tu punto de acceso al auditorio. Identifícate para comenzar a validar boletos.'}</Text></View>
      {!connected && <View style={s.warning}><Text style={s.warningText}>{server ? 'No hay conexión con el servidor del auditorio. Comprueba la red para continuar.' : 'Configura la dirección del servidor del auditorio para conectar este lector.'}</Text><Button quiet onPress={server ? reconnect : () => setConfigOpen(true)} disabled={connection === 'connecting'}>{server ? 'Reintentar conexión' : 'Configurar conexión'}</Button></View>}
      {authError ? <Text accessibilityRole="alert" style={s.error}>{authError}</Text> : null}
      {!session ? <View style={s.card}>
        <Text style={s.eyebrow}>01 / ACCESO DEL OPERADOR</Text><Text style={s.cardTitle}>Entra con tu cuenta</Text><Text style={s.copy}>Usa la cuenta de personal que te asignó administración.</Text>
        {config?.deviceRequired && <Text style={s.error}>Este servidor exige un escáner registrado. Usa un lector enrolado desde el panel web o solicita ayuda a administración.</Text>}
        <Field label="Correo" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="username" />
        <Field label="Contraseña" value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" />
        {config?.pinRequired && <Field label="PIN de demostración" value={pin} onChangeText={setPin} secureTextEntry keyboardType="number-pad" />}
        <Field label="Puerta de acceso" value={gate} onChangeText={setGate} autoCapitalize="characters" />
        <View style={s.gates}>{GATES.map((value, i) => <Pressable key={value} accessibilityRole="button" accessibilityLabel={`Elegir ${value}`} onPress={() => setGate(value)} style={[s.gateChip, gate === value && s.gateActive]}><Text style={[s.small, gate === value && s.lime]}>{['Norte', 'VIP', 'Sur', 'Palcos'][i]}</Text></Pressable>)}</View>
        <Button onPress={() => login()} disabled={!connected || !config || authBusy || config.deviceRequired}>{authBusy ? 'Comprobando acceso…' : 'Iniciar sesión →'}</Button>
        {conflict && <Button quiet onPress={() => login(true)} disabled={authBusy}>Cerrar mi otra sesión y entrar aquí</Button>}
        <Text style={s.footnote}>Solo cuentas de personal o administración. La cámara se activa cuando tú lo indiques.</Text>
      </View> : <>
        <View style={s.operatorCard}><View style={s.flex}><Text style={s.eyebrow}>TU PUERTA</Text><Text style={s.operatorName}>{session.operator.gateId}</Text><Text style={s.copy}>{session.operator.name || email}</Text></View><Button quiet onPress={logout} disabled={phase === 'checking'}>Salir</Button></View>
        <View style={[s.eventCard, !eventReady && s.warning]}><Text style={s.eyebrow}>{access?.eventRequired ? 'EVENTO AUTORIZADO' : 'MODO DEMOSTRACIÓN'}</Text><Text style={s.eventName}>{eventReady ? (access?.event?.name || dashboard?.event?.name || 'Preparando evento…') : 'Puerta sin evento disponible'}</Text><Text style={s.copy}>{eventReady ? [when(dashboard?.event?.eventDate), dashboard?.event?.venue].filter(Boolean).join(' · ') : 'Administración debe configurar un evento publicado antes de comenzar.'}</Text></View>
        <View style={s.scannerCard} onLayout={(event) => { scannerY.current = event.nativeEvent.layout.y; }}>
          <View style={s.sectionRow}><Text style={s.eyebrow}>02 / LECTOR DE BOLETOS</Text><Text style={s.small}>{phase === 'checking' ? 'Verificando…' : cameraOn ? 'Cámara activa' : 'En espera'}</Text></View>
          <View style={s.cameraChoice}><Text style={s.small}>Cámara seleccionada: {selectedCamera.label}</Text><Button quiet onPress={showCameras} disabled={!operational || cameraListing || phase === 'checking' || phase === 'cooldown'}>{cameraListing ? 'Buscando cámaras…' : 'Elegir cámara'}</Button></View>
          <View style={s.viewport}>
            {cameraOn && operational ? <DeviceCamera key={selectedCamera.id} selected={selectedCamera} torch={torch} scanning={cameraReady && phase === 'scanning' && !cameraPickerOpen} onBarcode={readBarcode}
              onReady={(info) => { setCameraReady(true); setCanTorch(info.torchAvailable); }} onCameras={setCameras}
              onError={(message) => { endCamera(); setCameraError(message); }} /> : <View style={s.cameraEmpty}><Text style={s.scanSymbol}>⌗</Text><Text style={s.emptyTitle}>El QR del cliente va aquí</Text><Text style={s.emptyCopy}>Pídele que abra el boleto en su Wallet y aumente el brillo de su pantalla.</Text></View>}
            <Reticle animated={cameraOn && phase === 'scanning'} pulse={pulse} />
            {cameraOn && phase === 'checking' && <View style={s.checking}><ActivityIndicator size="large" color={C.cameraAccent} /><Text style={[s.emptyTitle, s.overlayText]}>Comprobando boleto…</Text></View>}
            {cameraOn && !cameraReady && <View style={s.cameraLabel}><Text style={[s.small, s.overlayText]}>Iniciando cámara…</Text></View>}
          </View>
          {cameraError ? <Text accessibilityRole="alert" style={s.error}>{cameraError}</Text> : null}
          {presentation && <View accessibilityLiveRegion="polite" onLayout={(event) => scroll.current?.scrollTo({ y: Math.max(0, scannerY.current + event.nativeEvent.layout.y - 22), animated: !reduceMotion })} style={[s.result, { backgroundColor: presentation.background, borderColor: presentation.color }]}><Text style={[s.resultEyebrow, { color: presentation.color }]}>{presentation.symbol} {presentation.label}</Text><Text style={[s.resultTitle, { color: presentation.color }]}>{presentation.title}</Text><Text style={s.resultCopy}>{presentation.message}</Text>{result.ticket && <Text style={s.seat}>{[result.ticket.section, result.ticket.row && result.ticket.seat ? `${result.ticket.row}–${result.ticket.seat}` : ''].filter(Boolean).join(' / ')}</Text>}</View>}
          {phase === 'result' || phase === 'cooldown' ? <Button onPress={nextTicket} disabled={!operational || phase === 'cooldown'}>{phase === 'cooldown' ? 'Preparando lector…' : 'Escanear siguiente →'}</Button> : !cameraOn ? <Button onPress={startCamera} disabled={!operational}>Activar cámara</Button> : <Text style={s.guidance}>{phase === 'checking' ? 'Espera la respuesta del servidor.' : 'Encuadra un solo QR. La lectura se pausa después de cada boleto.'}</Text>}
          {permission && !permission.granted && !permission.canAskAgain && <Button quiet onPress={() => Linking.openSettings().catch(() => setCameraError('Abre los ajustes del dispositivo y permite el uso de la cámara.'))}>Abrir ajustes de cámara</Button>}
          {cameraOn && <View style={s.controls}><Button quiet onPress={() => setTorch((value) => !value)} disabled={!canTorch || phase === 'checking'} accessibilityLabel={torch ? 'Apagar linterna' : 'Encender linterna'}>{torch ? 'Linterna encendida' : 'Linterna'}</Button><Button quiet onPress={endCamera}>Apagar</Button></View>}
          <Text style={s.footnote}>Solo «Adelante» autoriza el ingreso. Un QR vencido, usado o de otro evento se rechaza.</Text>
        </View>
        <View style={s.metrics}><View style={s.metric}><Text style={s.metricValue}>{dashboard?.occupancy?.checkedInCount ?? '—'}</Text><Text style={s.small}>Personas dentro</Text></View><View style={s.metric}><Text style={s.metricValue}>{dashboard?.occupancy?.totalCapacity ?? '—'}</Text><Text style={s.small}>Aforo del evento</Text></View></View>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded((value) => !value)} style={s.activityToggle}><Text style={s.activityTitle}>Actividad reciente</Text><Text style={s.lime}>{expanded ? '−' : '+'}</Text></Pressable>
        {expanded && <View style={s.activity}>{(dashboard?.recentLedger || []).slice(0, 8).map((entry) => <View style={s.activityRow} key={entry.blockHash}><View style={s.flex}><Text style={s.activityTitle}>{RESULTS[entry.validationResult]?.title || 'Lectura registrada'}</Text><Text style={s.small}>{entry.gateId} · {when(entry.timestampIso)}</Text></View><Text style={s.small}>{entry.seatLabel}</Text></View>)}{!dashboard?.recentLedger?.length && <Text style={s.copy}>Todavía no hay lecturas registradas.</Text>}</View>}
      </>}
      <Text style={s.footer}>AUDITORIO / CONTROL DE ACCESO{Platform.OS === 'web' ? ' · Vista web de Expo' : ''}</Text>
    </ScrollView>
    <Modal visible={cameraPickerOpen} transparent animationType={reduceMotion ? 'none' : 'fade'} onRequestClose={() => setCameraPickerOpen(false)}><View style={s.modalBackdrop}><View style={s.modal}><Text style={s.eyebrow}>CÁMARAS DEL DISPOSITIVO</Text><Text style={s.cardTitle}>Elige tu cámara</Text><Text style={s.copy}>{Platform.OS === 'web' ? 'Cámaras autorizadas en este navegador. Puedes conectar una webcam externa y actualizar la lista.' : Platform.OS === 'ios' ? 'Activa la cámara para consultar también sus lentes disponibles.' : 'Elige la cámara frontal o trasera del dispositivo.'}</Text>
      <ScrollView style={s.cameraList}>{[AUTOMATIC_CAMERA, ...cameras].map((camera) => <Pressable key={camera.id} accessibilityRole="button" accessibilityLabel={camera.label} accessibilityState={{ selected: camera.id === selectedCamera.id, disabled: phase === 'checking' || phase === 'cooldown' }} disabled={phase === 'checking' || phase === 'cooldown'} onPress={() => chooseCamera(camera)} style={[s.cameraItem, camera.id === selectedCamera.id && s.cameraItemSelected]}><Text style={s.copy}>{camera.label}</Text><Text style={s.lime}>{camera.id === selectedCamera.id ? '✓' : '→'}</Text></Pressable>)}</ScrollView>
      {Platform.OS === 'web' && <Button quiet onPress={showCameras} disabled={cameraListing}>Actualizar cámaras</Button>}<Button quiet onPress={() => setCameraPickerOpen(false)}>Volver al lector</Button></View></View></Modal>
    <Modal visible={configOpen} transparent animationType={reduceMotion ? 'none' : 'fade'} onRequestClose={() => setConfigOpen(false)}><View style={s.modalBackdrop}><View style={s.modal}><Text style={s.eyebrow}>CONFIGURACIÓN DEL LECTOR</Text><Text style={s.cardTitle}>Conecta con el auditorio</Text><Text style={s.copy}>En el teléfono usa la dirección IP de la computadora y el puerto 4000. Ambos deben estar en la misma red Wi-Fi.</Text><Field label="Dirección del servidor" value={address} onChangeText={setAddress} autoCapitalize="none" autoCorrect={false} keyboardType="url" placeholder="http://192.168.1.10:4000" />{authError ? <Text style={s.error}>{authError}</Text> : null}<Text style={s.footnote}>Cambiar de servidor cierra la sesión actual. Lector: {scannerId}</Text><Button onPress={saveAddress} disabled={authBusy || phase === 'checking'}>Guardar conexión</Button><Button quiet onPress={() => setConfigOpen(false)}>Volver al lector</Button></View></View></Modal>
  </SafeAreaView>;
}
export default function App() {
  const theme = getTheme(useColorScheme());
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(theme.C.bg).catch(() => {});
    if (Platform.OS === 'web') document.documentElement.style.colorScheme = theme.scheme;
  }, [theme]);
  return <ThemeContext.Provider value={theme}><SafeAreaProvider><OperatorApp /></SafeAreaProvider></ThemeContext.Provider>;
}
