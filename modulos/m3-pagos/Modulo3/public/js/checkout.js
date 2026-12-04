document.addEventListener('DOMContentLoaded', () => {
    const config = window.M3_CONFIG;
    const metadataForm = document.getElementById('metadata-form');
    const stripeForm = document.getElementById('stripe-form');
    const simForm = document.getElementById('simulated-form');
    const btnInit = document.getElementById('btn-init-payment');
    const btnConfirm = document.getElementById('btn-confirm-payment');
    const btnReserve = document.getElementById('btn-reserve');
    const statusBox = document.getElementById('status-message');
    const ticketList = document.getElementById('ticket-list');
    const breakdown = document.getElementById('seat-breakdown');
    const liveIndicator = document.getElementById('live-indicator');

    const maxSeats = Math.max(1, Number(config.maxSeats) || 1);

    let ecdhSession = null;
    let activeReservationId = null;
    let countdownInterval = null;
    let stripe = null;
    let elements = null;
    let paymentId = null;
    let paid = false;
    // Access token del Módulo 1: solo en memoria (se pierde al recargar).
    let accessToken = null;

    // ---------- Estado del mapa ----------
    // seatEls: id del asiento (M2: UUID; simulado: "A-12") -> botón. seatStatus: FREE | LOCKED | SOLD.
    const seatEls = new Map();
    const seatStatus = new Map();
    const selected = new Set();
    const mine = new Set(); // asientos del bloqueo activo de ESTE comprador
    document.querySelectorAll('#seat-grid .seat').forEach((el) => {
        seatEls.set(el.dataset.seatId, el);
        seatStatus.set(el.dataset.seatId, el.dataset.status);
    });
    (config.selectedSeats || []).forEach((id) => {
        if (seatStatus.get(id) === 'FREE' && selected.size < maxSeats) selected.add(id);
    });

    function loggedIn() {
        return config.mockM1 || !!accessToken;
    }

    function authHeader() {
        return config.mockM1 ? 'Bearer mock_jwt_token_buyer' : `Bearer ${accessToken}`;
    }

    async function m1Request(path, body) {
        const res = await fetch(`${config.authBase}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, application/problem+json' },
            body: JSON.stringify(body),
            credentials: 'omit',
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
            // Mensajes para el comprador; el detalle técnico de M1 queda en la consola.
            console.warn('[cuenta]', res.status, json);
            const campos = JSON.stringify(json.errors || json.detail || '');
            const mensaje = {
                401: 'Correo o contraseña incorrectos.',
                409: 'Ya existe una cuenta con ese correo. Inicia sesión.',
                429: 'Hiciste muchos intentos seguidos. Espera un momento y vuelve a intentarlo.',
            }[res.status]
                || (res.status === 422 && campos.includes('email') ? 'Revisa que el correo esté bien escrito.' : null)
                || (res.status === 422 && campos.includes('password') ? 'La contraseña debe tener al menos 8 caracteres.' : null)
                || (typeof json.detail === 'string' ? json.detail : null)
                || 'No pudimos entrar a tu cuenta. Intenta de nuevo.';
            throw new Error(mensaje);
        }
        return json;
    }

    async function api(path, body) {
        const res = await fetch(`${config.apiBase}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'Authorization': authHeader() },
            body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        return { res, data };
    }

    function base64ToArrayBuffer(base64) {
        const binary = window.atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes.buffer;
    }

    function base64UrlToBytes(s) {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
        return new Uint8Array(base64ToArrayBuffer(b64));
    }

    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary);
    }

    function setStepState(stepId, state) {
        const el = document.getElementById(stepId);
        if (!el) return;
        el.classList.remove('pending', 'done', 'error');
        el.classList.add(state);
    }

    function showMessage(text, type = 'info') {
        statusBox.textContent = text;
        statusBox.className = text ? `alert ${type}` : 'alert hidden';
    }

    // ---------- Pasos de la compra: asientos -> cuenta -> pago -> listo ----------
    const STEPS = ['asientos', 'cuenta', 'pago', 'listo'];
    function goTo(step) {
        document.querySelectorAll('[data-step]').forEach((el) => el.classList.toggle('hidden', el.dataset.step !== step));
        const idx = STEPS.indexOf(step);
        document.querySelectorAll('#stepper li').forEach((li) => {
            const i = STEPS.indexOf(li.dataset.for);
            li.classList.toggle('done', i < idx);
            if (i === idx) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
        });
        showMessage('');
        const card = document.querySelector(`[data-step="${step}"]`);
        if (card && card.getBoundingClientRect().top < 0) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => goTo(b.dataset.back)));

    function formatCurrency(amountMinor, currency) {
        return new Intl.NumberFormat('es-MX', {
            style: 'currency',
            currency: currency || 'MXN',
        }).format(amountMinor / 100);
    }

    function labelOf(id) {
        return seatEls.get(id)?.dataset.label || id;
    }

    function priceOf(id) {
        const seat = seatEls.get(id);
        const raw = seat?.dataset.amountMinor;
        const amount = raw === undefined || raw === '' ? NaN : Number(raw);
        return Number.isSafeInteger(amount) && amount >= 0 && seat.dataset.currency === 'MXN' ? amount : null;
    }

    function renderTotal(amountMinor, currency, count) {
        const text = amountMinor === null ? 'Por confirmar' : formatCurrency(amountMinor, currency);
        document.getElementById('total-amount').textContent = text;
        document.getElementById('selection-total').textContent = text;
        document.getElementById('selection-count').textContent = count === 0
            ? 'Sin asientos seleccionados'
            : `${count} asiento${count === 1 ? '' : 's'} seleccionado${count === 1 ? '' : 's'}`;
    }

    // ---------- Pintado de asientos ----------
    function paintSeat(id) {
        const el = seatEls.get(id);
        if (!el) return;
        const status = seatStatus.get(id);
        const isMine = mine.has(id);
        const isSelected = selected.has(id);
        el.classList.remove('seat--free', 'seat--locked', 'seat--sold', 'seat--mine', 'seat--selected');
        let cls = 'seat--free';
        let text = 'Libre';
        if (status === 'SOLD') {
            cls = isMine ? 'seat--mine' : 'seat--sold';
            text = isMine ? 'Tuyo · vendido' : 'Vendido';
        } else if (isMine) {
            cls = 'seat--mine';
            text = 'Tuyo';
        } else if (status === 'LOCKED') {
            cls = 'seat--locked';
            text = 'Apartado';
        }
        el.classList.add(cls);
        if (isSelected) {
            el.classList.add('seat--selected');
            text = 'Elegido';
        }
        el.dataset.status = status;
        const price = priceOf(id);
        el.dataset.priceLabel = price === null ? 'precio por confirmar' : `${formatCurrency(price, 'MXN')} MXN`;
        el.querySelector('.seat-state').textContent = `${text} · ${el.dataset.priceLabel}`;
        el.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
        // Solo se puede elegir un asiento libre y mientras no haya un bloqueo activo.
        el.disabled = status !== 'FREE' || !!activeReservationId;
    }

    function flash(id) {
        const el = seatEls.get(id);
        if (!el) return;
        el.classList.add('seat--flash');
        setTimeout(() => el.classList.remove('seat--flash'), 900);
    }

    function updateSelectionUi() {
        if (activeReservationId) {
            btnReserve.disabled = true;
            return;
        }
        const labels = [...selected].map(labelOf);
        document.getElementById('seat-id').textContent = labels.length ? labels.join(', ') : 'Ninguno todavía';
        const seats = [...selected].map((id) => ({ seatId: labelOf(id), zona: seatEls.get(id).dataset.zone, amountMinor: priceOf(id) }));
        const priced = seats.every((seat) => seat.amountMinor !== null);
        renderTotal(priced ? seats.reduce((total, seat) => total + seat.amountMinor, 0) : null, 'MXN', seats.length);
        renderBreakdown(priced ? seats : [], 'MXN');
        btnReserve.disabled = selected.size === 0 || paid || !priced;
        btnReserve.textContent = selected.size === 0
            ? 'Elige al menos un asiento'
            : !priced ? 'Precio no disponible. Actualiza el mapa.' : `Continuar con ${selected.size} asiento${selected.size > 1 ? 's' : ''}`;
    }

    function setSeatStatus(id, status) {
        const before = seatStatus.get(id);
        seatStatus.set(id, status);
        if (status !== 'FREE' && selected.has(id)) {
            // Otro comprador lo tomó mientras lo tenías elegido.
            selected.delete(id);
            showMessage(`Otra persona acaba de ${status === 'SOLD' ? 'comprar' : 'apartar'} el asiento ${labelOf(id)}. Elige otro.`, 'error');
            updateSelectionUi();
        }
        paintSeat(id);
        if (before !== status) flash(id);
    }

    seatEls.forEach((el, id) => {
        el.addEventListener('click', () => {
            if (activeReservationId || seatStatus.get(id) !== 'FREE') return;
            if (selected.has(id)) {
                selected.delete(id);
            } else {
                if (selected.size >= maxSeats) {
                    showMessage(`Puedes elegir hasta ${maxSeats} asiento${maxSeats > 1 ? 's' : ''} por compra.`, 'error');
                    return;
                }
                selected.add(id);
            }
            paintSeat(id);
            updateSelectionUi();
        });
        paintSeat(id);
    });
    updateSelectionUi();

    // ---------- Mapa en vivo (WebSocket de M2, mensajes firmados con HMAC por conexión) ----------
    const M2_STATUS = { DISPONIBLE: 'FREE', BLOQUEADO: 'LOCKED', VENDIDO: 'SOLD' };
    const seatVersions = new Map(); // asiento_id -> última version aplicada

    function setLive(state, text) {
        if (!liveIndicator) return;
        liveIndicator.dataset.state = state;
        liveIndicator.textContent = text;
    }

    // JSON canónico idéntico a boletos_common.canonical_json (los payloads del mapa solo traen ASCII y enteros).
    function canonical(v) {
        if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
        if (v && typeof v === 'object') {
            return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
        }
        return JSON.stringify(v);
    }

    function startLiveMap() {
        if (!config.liveEventId) return; // M2 simulado: mapa estático como antes
        if (!('WebSocket' in window) || !(window.crypto && window.crypto.subtle) || !window.isSecureContext) {
            setLive('unavailable', 'Sin actualización en vivo');
            return;
        }

        let attempt = 0;
        let current = null;

        const scheduleReconnect = () => {
            // Espera creciente con un poco de azar: 1 s, 2 s, 4 s… hasta 30 s.
            const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 400);
            attempt = Math.min(attempt + 1, 5);
            setLive('reconnecting', 'Reconectando…');
            setTimeout(connect, delay);
        };

        const connect = () => {
            const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            const url = `${proto}//${window.location.host}${config.wsBase}${encodeURIComponent(config.liveEventId)}`;
            let sock;
            try {
                sock = new WebSocket(url);
            } catch (e) {
                scheduleReconnect();
                return;
            }
            current = sock;
            let key = null; // CryptoKey HMAC de ESTA conexión (no exportable, solo verify)
            let chain = Promise.resolve(); // la verificación es asíncrona: se procesa en orden de llegada

            const handle = async (raw) => {
                let m;
                try { m = JSON.parse(raw); } catch { return; }
                if (!m || typeof m !== 'object') return;

                if (m.type === 'hello') {
                    if (typeof m.map_key !== 'string') return;
                    // map_key viene en base64 estándar (contrato de M2).
                    key = await window.crypto.subtle.importKey(
                        'raw', base64ToArrayBuffer(m.map_key), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
                    );
                    return;
                }
                if (!key || typeof m.sig !== 'string' || !m.payload || typeof m.payload !== 'object') return;

                // crypto.subtle.verify compara en tiempo constante; nunca se calcula la firma y se compara con ===.
                const ok = await window.crypto.subtle.verify(
                    'HMAC', key, base64UrlToBytes(m.sig), new TextEncoder().encode(canonical(m.payload))
                );
                if (!ok) {
                    console.warn('[mapa M2] mensaje con firma inválida descartado');
                    return;
                }
                const p = m.payload;
                if (p.evento_id !== config.liveEventId) return;

                if (m.type === 'snapshot' && Array.isArray(p.asientos)) {
                    for (const a of p.asientos) {
                        if (!seatEls.has(a.id) || !M2_STATUS[a.estado]) continue;
                        seatVersions.set(a.id, a.version);
                        setSeatStatus(a.id, M2_STATUS[a.estado]);
                    }
                    attempt = 0;
                    setLive('live', 'En vivo');
                } else if (m.type === 'seat_update') {
                    const prev = seatVersions.has(p.asiento_id) ? seatVersions.get(p.asiento_id) : -1;
                    if (!Number.isInteger(p.version) || p.version <= prev) return; // viejo o repetido
                    if (!M2_STATUS[p.estado]) return;
                    seatVersions.set(p.asiento_id, p.version);
                    if (seatEls.has(p.asiento_id)) setSeatStatus(p.asiento_id, M2_STATUS[p.estado]);
                }
            };

            sock.onmessage = (ev) => {
                chain = chain.then(() => handle(ev.data)).catch((err) => console.warn('[mapa M2]', err));
            };
            sock.onclose = () => {
                if (current === sock) scheduleReconnect();
            };
        };

        setLive('connecting', 'Conectando…');
        connect();
    }

    // ---------- Reserva (1 a 6 asientos en un solo bloqueo) ----------
    function renderBreakdown(seats, currency) {
        breakdown.replaceChildren();
        if (!seats || seats.length < 1) {
            breakdown.classList.add('hidden');
            return;
        }
        seats.forEach((s) => {
            const li = document.createElement('li');
            const a = document.createElement('span');
            a.textContent = `${s.seatId}${s.zona ? ` (${s.zona.charAt(0)}${s.zona.slice(1).toLowerCase()})` : ''}`;
            const b = document.createElement('strong');
            b.textContent = formatCurrency(s.amountMinor, currency);
            li.append(a, b);
            breakdown.appendChild(li);
        });
        breakdown.classList.remove('hidden');
    }

    function resetReservation(lockText) {
        if (countdownInterval) clearInterval(countdownInterval);
        const previous = [...mine];
        activeReservationId = null;
        ecdhSession = null;
        paymentId = null;
        mine.clear();
        previous.forEach(paintSeat);
        seatEls.forEach((_, id) => paintSeat(id));
        document.getElementById('reservation-id').textContent = 'sin apartar';
        document.getElementById('lock-status').textContent = lockText;
        document.getElementById('countdown-timer').textContent = '--:--';
        document.getElementById('timer-box').classList.add('hidden');
        renderTotal(0, 'MXN', 0);
        renderBreakdown([], 'MXN');
        ['step-ecdh', 'step-hkdf', 'step-stripe'].forEach((s) => setStepState(s, 'pending'));
        simForm.classList.add('hidden');
        stripeForm.classList.add('hidden');
        simForm.querySelectorAll('button').forEach((b) => { b.disabled = false; });
        metadataForm.classList.remove('hidden');
        btnInit.disabled = true;
        btnInit.textContent = 'Continuar al pago';
        updateSelectionUi();
        goTo('asientos');
    }

    function startCountdown(remainingSeconds) {
        const timerEl = document.getElementById('countdown-timer');
        let secondsLeft = Number(remainingSeconds) || 0;

        if (countdownInterval) clearInterval(countdownInterval);

        const render = () => {
            const mins = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
            const secs = String(secondsLeft % 60).padStart(2, '0');
            timerEl.textContent = `${mins}:${secs}`;
        };

        render();

        countdownInterval = setInterval(async () => {
            secondsLeft--;
            if (secondsLeft <= 0) {
                clearInterval(countdownInterval);
                const reservationId = activeReservationId;
                btnConfirm.disabled = true;
                if (reservationId) {
                    await api('/asientos/expirar', { reservationId }).catch(() => {});
                }
                resetReservation('Se liberaron por tiempo');
                showMessage('Se terminó el tiempo para pagar y tus asientos se liberaron. Puedes elegirlos de nuevo.', 'error');
                return;
            }
            render();
        }, 1000);
    }

    async function reserveSelected() {
        if (activeReservationId || selected.size === 0 || !loggedIn()) return;
        btnReserve.disabled = true;
        const seatIds = [...selected];
        btnReserve.textContent = 'Apartando…';
        showMessage('Apartando tus asientos…', 'info');
        try {
            const { res: lockRes, data: lockData } = await api('/asientos/reservar', {
                seatIds,
                ...(config.liveEventId ? { eventId: config.liveEventId } : {}),
            });
            if (!lockRes.ok || lockData.status !== 'ok') {
                throw new Error(lockData.message || 'Los asientos no están disponibles.');
            }
            const reservation = lockData.reservation;
            activeReservationId = reservation.reservationId;
            selected.clear();
            (reservation.seats || []).forEach((s) => {
                mine.add(s.asientoId);
                if (seatStatus.get(s.asientoId) === 'FREE') seatStatus.set(s.asientoId, 'LOCKED');
            });
            seatEls.forEach((_, id) => paintSeat(id));
            document.getElementById('reservation-id').textContent = activeReservationId;
            startCountdown(reservation.remainingSeconds);

            const { res: response, data } = await api('/sesion', { reservationId: activeReservationId });
            if (!response.ok || data.status !== 'ok') {
                throw new Error(data.message || 'No pudimos preparar tu pago. Intenta de nuevo.');
            }

            ecdhSession = data.session;
            const summary = data.reservationSummary;
            document.getElementById('event-name').textContent = summary.eventName;
            document.getElementById('event-venue').textContent = summary.venue;
            document.getElementById('seat-id').textContent = summary.seatId;
            const n = (summary.seats || []).length || 1;
            document.getElementById('lock-status').textContent =
                n > 1 ? `Tus ${n} asientos están apartados` : 'Tu asiento está apartado';
            renderTotal(summary.amountMinor, summary.currency, n);
            document.getElementById('timer-box').classList.remove('hidden');
            renderBreakdown(summary.seats, summary.currency);

            setStepState('step-ecdh', 'done');
            btnInit.disabled = false;
            goTo('pago');
        } catch (err) {
            setStepState('step-ecdh', 'error');
            if (activeReservationId) {
                // El bloqueo existe pero falló la sesión: se suelta para no retener asientos.
                await api('/asientos/expirar', { reservationId: activeReservationId }).catch(() => {});
                resetReservation('Aún no apartas asientos');
            } else {
                goTo('asientos');
                updateSelectionUi();
            }
            showMessage(err.message, 'error');
        }
    }

    // "Continuar": sin sesión pasa a la cuenta; con sesión aparta y va al pago.
    btnReserve.addEventListener('click', () => {
        if (!loggedIn()) {
            goTo('cuenta');
            document.getElementById('login-email')?.focus();
            return;
        }
        reserveSelected();
    });

    // "Cambiar asientos" desde el pago: suelta el bloqueo actual.
    document.getElementById('btn-cancel-order')?.addEventListener('click', async () => {
        if (activeReservationId && !paid) {
            await api('/asientos/expirar', { reservationId: activeReservationId }).catch(() => {});
        }
        resetReservation('Aún no apartas asientos');
    });

    // ---------- Validador de tarjeta (Luhn + BIN) ----------
    function isValidLuhn(cardNumber) {
        let sum = 0;
        let shouldDouble = false;
        for (let i = cardNumber.length - 1; i >= 0; i--) {
            let digit = parseInt(cardNumber.charAt(i), 10);
            if (shouldDouble) {
                digit *= 2;
                if (digit > 9) digit -= 9;
            }
            sum += digit;
            shouldDouble = !shouldDouble;
        }
        return sum % 10 === 0;
    }

    // Icono del sprite SVG de la vista (#i-…), sin emojis.
    function icon(name) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('class', 'icon');
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS(ns, 'use');
        use.setAttribute('href', `#i-${name}`);
        svg.appendChild(use);
        return svg;
    }

    // Renglones con icono para el resultado del validador de tarjeta.
    function setBinResult(el, tone, rows) {
        el.replaceChildren();
        el.dataset.tone = tone;
        rows.forEach(([name, text, strong]) => {
            const row = document.createElement('span');
            row.className = 'icon-row';
            row.appendChild(icon(name));
            const t = document.createElement(strong ? 'strong' : 'span');
            t.textContent = text;
            row.appendChild(t);
            el.appendChild(row);
        });
    }

    document.getElementById('btn-check-bin')?.addEventListener('click', async () => {
        const raw = document.getElementById('bin-input').value.replace(/\D/g, '');
        const resultEl = document.getElementById('bin-result');

        if (raw.length < 15 || raw.length > 16) {
            resultEl.textContent = 'Ingresa el numero completo de la tarjeta (15 o 16 digitos).';
            return;
        }

        if (!isValidLuhn(raw)) {
            setBinResult(resultEl, 'error', [['circle-x', 'Número de tarjeta inválido: no pasa la verificación de Luhn.', true]]);
            return;
        }

        const bin6 = raw.substring(0, 6);
        const last4 = raw.substring(raw.length - 4);
        resultEl.textContent = `Luhn valido (**** ${last4}). Consultando banco emisor para BIN ${bin6}...`;

        try {
            const res = await fetch(`${config.apiBase}/bin/${encodeURIComponent(bin6)}`);
            const json = await res.json();
            if (!res.ok) throw new Error(json.message || 'BIN no encontrado');
            const d = json.data;
            setBinResult(resultEl, 'success', [
                ['circle-check', `Tarjeta válida (**** ${last4})`, true],
                ['landmark', `Banco: ${d.bank}`],
                ['credit-card', `Red y tipo: ${d.scheme} ${d.type} (${d.tier || 'estándar'})`],
                ['globe', `País: ${d.country}`],
            ]);
        } catch (err) {
            setBinResult(resultEl, 'warning', [['triangle-alert', `Luhn válido (**** ${last4}), pero ${err.message}`]]);
        }
    });

    // ---------- Túnel ECDH P-256 + HKDF + AES-GCM ----------
    async function encryptMetadata(metadataObj) {
        const clientKeyPair = await window.crypto.subtle.generateKey(
            { name: 'ECDH', namedCurve: 'P-256' },
            true,
            ['deriveBits']
        );

        const serverPublicKey = await window.crypto.subtle.importKey(
            'spki',
            base64ToArrayBuffer(ecdhSession.serverPublicKey),
            { name: 'ECDH', namedCurve: 'P-256' },
            false,
            []
        );

        const sharedSecretBits = await window.crypto.subtle.deriveBits(
            { name: 'ECDH', public: serverPublicKey },
            clientKeyPair.privateKey,
            256
        );

        const hkdfKey = await window.crypto.subtle.importKey(
            'raw',
            sharedSecretBits,
            'HKDF',
            false,
            ['deriveKey']
        );

        const aesKey = await window.crypto.subtle.deriveKey(
            {
                name: 'HKDF',
                hash: 'SHA-256',
                salt: base64ToArrayBuffer(ecdhSession.salt),
                info: new TextEncoder().encode(ecdhSession.hkdfInfo),
            },
            hkdfKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt']
        );

        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const encodedPayload = new TextEncoder().encode(JSON.stringify(metadataObj));

        const ciphertextBuffer = await window.crypto.subtle.encrypt(
            { name: 'AES-GCM', iv },
            aesKey,
            encodedPayload
        );

        const clientPublicKeySpki = await window.crypto.subtle.exportKey(
            'spki',
            clientKeyPair.publicKey
        );

        return {
            clientPublicKey: arrayBufferToBase64(clientPublicKeySpki),
            iv: arrayBufferToBase64(iv.buffer),
            ciphertext: arrayBufferToBase64(ciphertextBuffer),
        };
    }

    metadataForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!ecdhSession) {
            showMessage('Primero elige y aparta tus asientos.', 'error');
            return;
        }

        btnInit.disabled = true;
        btnInit.textContent = 'Protegiendo tus datos…';
        showMessage('');

        try {
            const buyerName = document.getElementById('buyer-name').value.trim();
            const buyerPhone = document.getElementById('buyer-phone').value.trim();
            const buyerEmail = document.getElementById('buyer-email').value.trim();

            const encrypted = await encryptMetadata({
                buyerName,
                buyerPhone,
                buyerEmail,
                reservationId: activeReservationId,
                clientTimestamp: new Date().toISOString(),
            });

            setStepState('step-hkdf', 'done');

            const { res: response, data } = await api('/intentos', {
                sessionId: ecdhSession.sessionId,
                clientPublicKey: encrypted.clientPublicKey,
                iv: encrypted.iv,
                ciphertext: encrypted.ciphertext,
            });
            if (!response.ok || data.status !== 'ok') {
                throw new Error(data.message || 'No pudimos preparar tu pago. Intenta de nuevo.');
            }

            paymentId = data.paymentId;
            if (data.gateway === 'simulado') {
                metadataForm.classList.add('hidden');
                simForm.classList.remove('hidden');
                setStepState('step-stripe', 'done');
                return;
            }

            stripe = Stripe(config.stripeKey);
            elements = stripe.elements({
                clientSecret: data.clientSecret,
                appearance: {
                    theme: 'stripe',
                    variables: {
                        colorPrimary: '#2b54d9',
                        colorBackground: '#ffffff',
                        colorText: '#18212f',
                        fontFamily: 'Manrope, system-ui, sans-serif',
                        borderRadius: '10px',
                    },
                },
            });

            const paymentElement = elements.create('payment', {
                wallets: {
                    link: 'never',
                },
            });
            paymentElement.mount('#payment-element');

            metadataForm.classList.add('hidden');
            stripeForm.classList.remove('hidden');
            setStepState('step-stripe', 'done');
            showMessage('Escribe los datos de tu tarjeta para terminar.', 'info');
        } catch (err) {
            setStepState('step-hkdf', 'error');
            showMessage(err.message, 'error');
            btnInit.disabled = false;
            btnInit.textContent = 'Continuar al pago';
        }
    });

    stripeForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!stripe || !elements) return;

        btnConfirm.disabled = true;
        btnConfirm.textContent = 'Procesando pago…';
        showMessage('');

        const { error, paymentIntent } = await stripe.confirmPayment({
            elements,
            redirect: 'if_required',
        });

        if (error) {
            showMessage(`Tu banco rechazó el pago: ${error.message} Revisa los datos o usa otra tarjeta.`, 'error');
            btnConfirm.disabled = false;
            btnConfirm.textContent = 'Pagar ahora';
        } else if (paymentIntent && paymentIntent.status === 'succeeded') {
            if (countdownInterval) clearInterval(countdownInterval);
            paid = true;
            document.getElementById('lock-status').textContent = 'Pagado';
            document.getElementById('timer-box').classList.add('hidden');
            document.getElementById('done-title').textContent = 'Pago aprobado';
            document.getElementById('done-hint').textContent = 'En unos segundos tus boletos aparecerán en tu Wallet. En la entrada muestra el código QR.';
            goTo('listo');
        }
    });

    // ---------- Pasarela simulada ----------
    async function confirmSimulated(outcome) {
        const { res, data } = await api('/simulado/confirmar', { paymentId, outcome });
        if (!res.ok || data.status !== 'ok') {
            const err = new Error(data.message || 'No se pudo confirmar el pago.');
            err.paymentStatus = data.paymentStatus;
            throw err;
        }
        return data;
    }

    function renderTickets(tickets) {
        ticketList.replaceChildren();
        (tickets || []).forEach((t) => {
            const li = document.createElement('li');
            const seat = document.createElement('span');
            seat.className = 'icon-row';
            seat.appendChild(icon('ticket'));
            seat.append(`Asiento ${t.seatId}`);
            const right = document.createElement('span');
            right.className = t.ticketId ? 'ticket-ok' : 'ticket-pending';
            right.textContent = t.ticketId ? 'Boleto listo' : 'En proceso';
            if (t.ticketId) right.title = `Boleto ${t.ticketId}`;
            li.append(seat, right);
            ticketList.appendChild(li);
        });
        ticketList.classList.toggle('hidden', !(tickets && tickets.length));
    }

    simForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        simForm.querySelectorAll('button').forEach((b) => { b.disabled = true; });
        try {
            const data = await confirmSimulated('succeeded');
            if (countdownInterval) clearInterval(countdownInterval);
            paid = true;
            document.getElementById('lock-status').textContent = 'Pagado';
            const tickets = data.tickets || [];
            tickets.forEach((t) => {
                const s = [...mine].find((id) => labelOf(id) === t.seatId);
                if (s && t.ticketId) { seatStatus.set(s, 'SOLD'); paintSeat(s); }
            });
            const issued = tickets.filter((t) => t.ticketId).length;
            if (data.walletUrl) document.getElementById('wallet-link').href = data.walletUrl;
            document.getElementById('timer-box').classList.add('hidden');
            if (tickets.length && issued === tickets.length) {
                document.getElementById('done-title').textContent =
                    issued > 1 ? `Tus ${issued} boletos están listos` : 'Tu boleto está listo';
            } else {
                document.getElementById('done-title').textContent = 'Pago aprobado';
                document.getElementById('done-hint').textContent =
                    'Algunos boletos todavía se están generando. Aparecerán en tu Wallet en unos minutos.';
            }
            renderTickets(tickets);
            goTo('listo');
        } catch (err) {
            if (err.paymentStatus === 'EXPIRED') {
                resetReservation('Se liberaron por tiempo');
            } else {
                simForm.querySelectorAll('button').forEach((b) => { b.disabled = false; });
            }
            showMessage(err.message, 'error');
        }
    });
    document.getElementById('btn-sim-decline').addEventListener('click', async () => {
        try {
            const data = await confirmSimulated('failed');
            if (data.released) {
                resetReservation('Aún no apartas asientos');
                showMessage('El pago fue rechazado y tus asientos se liberaron. Puedes elegirlos de nuevo.', 'error');
            } else {
                showMessage('El pago fue rechazado. Tus asientos siguen apartados mientras corre el tiempo; intenta otra vez.', 'error');
            }
        } catch (err) {
            showMessage(err.message, 'error');
        }
    });

    // ---------- Inicio de sesión con el Módulo 1 ----------
    btnInit.disabled = true;
    const loginForm = document.getElementById('login-form');
    if (!config.mockM1 && loginForm) {
        let registerMode = false;
        const btnLogin = document.getElementById('btn-login');

        // Un solo formulario con dos modos: entrar o crear cuenta (pide además el nombre).
        const setMode = (register) => {
            registerMode = register;
            document.getElementById('account-title').textContent = register ? 'Crea tu cuenta' : 'Inicia sesión';
            document.getElementById('name-group').classList.toggle('hidden', !register);
            document.getElementById('password-hint').classList.toggle('hidden', !register);
            document.getElementById('login-name').required = register;
            document.getElementById('login-password').autocomplete = register ? 'new-password' : 'current-password';
            btnLogin.textContent = register ? 'Crear cuenta y continuar' : 'Iniciar sesión y continuar';
            document.getElementById('switch-text').textContent = register ? '¿Ya tienes cuenta?' : '¿Primera vez aquí?';
            document.getElementById('link-register').textContent = register ? 'Inicia sesión' : 'Crea tu cuenta';
            showMessage('');
        };

        const signIn = async (email, password) => {
            const tokens = await m1Request('/auth/login', { email, password });
            accessToken = tokens.access_token;
            // No pedir dos veces lo mismo: el correo (y el nombre, si se registró) pasan al formulario de pago.
            const buyerEmail = document.getElementById('buyer-email');
            if (!buyerEmail.value) buyerEmail.value = email;
            const nombre = document.getElementById('login-name').value.trim();
            const buyerName = document.getElementById('buyer-name');
            if (nombre && !buyerName.value) buyerName.value = nombre;
            updateSelectionUi();
            if (selected.size) {
                await reserveSelected();
            } else {
                goTo('asientos');
                showMessage('Listo, ya iniciaste sesión. Elige tus asientos.', 'info');
            }
        };

        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const email = document.getElementById('login-email').value.trim();
            const password = document.getElementById('login-password').value;
            btnLogin.disabled = true;
            try {
                if (registerMode) {
                    const nombre = document.getElementById('login-name').value.trim() || email.split('@')[0];
                    await m1Request('/auth/register', { email, password, nombre });
                }
                await signIn(email, password);
            } catch (err) {
                showMessage(err.message, 'error');
            } finally {
                btnLogin.disabled = false;
            }
        });
        document.getElementById('link-register').addEventListener('click', (e) => {
            e.preventDefault();
            setMode(!registerMode);
        });
    }

    startLiveMap();
});
