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
            const detail = Array.isArray(json.detail) ? json.detail.map((d) => d.msg).join('; ') : (json.detail || json.title);
            throw new Error(detail || `Módulo 1 respondió ${res.status}`);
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
        statusBox.className = `alert ${type}`;
    }

    function formatCurrency(amountMinor, currency) {
        return new Intl.NumberFormat('es-MX', {
            style: 'currency',
            currency: currency || 'MXN',
        }).format(amountMinor / 100);
    }

    function labelOf(id) {
        return seatEls.get(id)?.dataset.label || id;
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
        el.querySelector('.seat-state').textContent = text;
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
        document.getElementById('seat-id').textContent = labels.length ? labels.join(', ') : 'Ninguno';
        btnReserve.disabled = !loggedIn() || selected.size === 0 || paid;
        btnReserve.textContent = selected.size > 1
            ? `Apartar ${selected.size} asientos`
            : 'Apartar asiento elegido';
        if (!loggedIn() && selected.size) {
            btnReserve.textContent = 'Inicia sesión para apartar';
        }
    }

    function setSeatStatus(id, status) {
        const before = seatStatus.get(id);
        seatStatus.set(id, status);
        if (status !== 'FREE' && selected.has(id)) {
            // Otro comprador lo tomó mientras lo tenías elegido.
            selected.delete(id);
            showMessage(`El asiento ${labelOf(id)} acaba de ser ${status === 'SOLD' ? 'vendido' : 'apartado'} por otra persona.`, 'error');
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
                    showMessage(`Puedes elegir hasta ${maxSeats} asiento${maxSeats > 1 ? 's' : ''} por orden.`, 'error');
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
            setLive('unavailable', 'Mapa en vivo no disponible (se usa la lista actual)');
            return;
        }

        let attempt = 0;
        let current = null;

        const scheduleReconnect = () => {
            // Espera creciente con un poco de azar: 1 s, 2 s, 4 s… hasta 30 s.
            const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 400);
            attempt = Math.min(attempt + 1, 5);
            setLive('reconnecting', `Mapa en vivo: reconectando en ${Math.round(delay / 1000)} s…`);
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
                    setLive('live', 'Mapa en vivo');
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

        setLive('connecting', 'Mapa en vivo: conectando…');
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
            a.textContent = `Asiento ${s.seatId}${s.zona ? ` · ${s.zona}` : ''}`;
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
        document.getElementById('reservation-id').textContent = 'Sin apartar';
        document.getElementById('lock-status').textContent = lockText;
        document.getElementById('countdown-timer').textContent = '--:--';
        document.getElementById('total-amount').textContent = formatCurrency(0, 'MXN');
        renderBreakdown([], 'MXN');
        ['step-ecdh', 'step-hkdf', 'step-stripe'].forEach((s) => setStepState(s, 'pending'));
        simForm.classList.add('hidden');
        stripeForm.classList.add('hidden');
        simForm.querySelectorAll('button').forEach((b) => { b.disabled = false; });
        if (loggedIn()) metadataForm.classList.remove('hidden');
        btnInit.disabled = true;
        btnInit.textContent = 'Cifrar orden y continuar al pago';
        updateSelectionUi();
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
                showMessage('El tiempo de retención terminó. Tus asientos fueron liberados; puedes elegir de nuevo.', 'error');
                if (reservationId) {
                    await api('/asientos/expirar', { reservationId }).catch(() => {});
                }
                resetReservation('Liberado por tiempo');
                timerEl.textContent = '00:00 (Expirado)';
                return;
            }
            render();
        }, 1000);
    }

    async function reserveSelected() {
        if (activeReservationId || selected.size === 0 || !loggedIn()) return;
        btnReserve.disabled = true;
        const seatIds = [...selected];
        showMessage(`Apartando ${seatIds.length} asiento${seatIds.length > 1 ? 's' : ''} en el Módulo 2...`, 'info');
        try {
            const { res: lockRes, data: lockData } = await api('/asientos/reservar', { seatIds });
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
                throw new Error(data.message || 'No se pudo iniciar la sesión ECDH.');
            }

            ecdhSession = data.session;
            const summary = data.reservationSummary;
            document.getElementById('event-name').textContent = summary.eventName;
            document.getElementById('event-venue').textContent = summary.venue;
            document.getElementById('seat-id').textContent = summary.seatId;
            document.getElementById('lock-status').textContent =
                (summary.seats || []).length > 1 ? `${summary.seats.length} asientos bloqueados` : 'Asiento bloqueado';
            document.getElementById('total-amount').textContent = formatCurrency(summary.amountMinor, summary.currency);
            renderBreakdown(summary.seats, summary.currency);

            setStepState('step-ecdh', 'done');
            btnInit.disabled = false;
            showMessage('Asientos apartados. Completa tus datos para cifrar la orden.', 'info');
        } catch (err) {
            setStepState('step-ecdh', 'error');
            if (activeReservationId) {
                // El bloqueo existe pero falló la sesión: se suelta para no retener asientos.
                await api('/asientos/expirar', { reservationId: activeReservationId }).catch(() => {});
                resetReservation('No disponible');
            } else {
                document.getElementById('lock-status').textContent = 'No disponible';
                updateSelectionUi();
            }
            showMessage(err.message, 'error');
        }
    }

    btnReserve.addEventListener('click', reserveSelected);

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

    document.getElementById('btn-check-bin')?.addEventListener('click', async () => {
        const raw = document.getElementById('bin-input').value.replace(/\D/g, '');
        const resultEl = document.getElementById('bin-result');

        if (raw.length < 15 || raw.length > 16) {
            resultEl.textContent = 'Ingresa el numero completo de la tarjeta (15 o 16 digitos).';
            return;
        }

        if (!isValidLuhn(raw)) {
            resultEl.innerHTML = '❌ <strong>Numero de tarjeta invalido</strong> (no pasa la verificacion matematica Luhn).';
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
            resultEl.replaceChildren();
            const lines = [
                `✅ Tarjeta válida (**** ${last4})`,
                `🏦 Banco: ${d.bank}`,
                `💳 Red / Tipo: ${d.scheme} · ${d.type} (${d.tier || 'ESTÁNDAR'}) · 🌍 País: ${d.country}`,
            ];
            lines.forEach((t, i) => {
                if (i) resultEl.appendChild(document.createElement('br'));
                resultEl.appendChild(document.createTextNode(t));
            });
        } catch (err) {
            resultEl.textContent = `⚠️ Luhn valido (**** ${last4}), pero: ${err.message}`;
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
            showMessage('Primero aparta tus asientos.', 'error');
            return;
        }

        btnInit.disabled = true;
        btnInit.textContent = 'Cifrando con AES-256-GCM...';
        showMessage('Derivando llave efimera y cifrando metadatos de la orden...', 'info');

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
                throw new Error(data.message || 'Error al crear el intento de pago.');
            }

            paymentId = data.paymentId;
            const totalText = data.amountMinor !== undefined ? ` Total ${formatCurrency(data.amountMinor, data.currency)}.` : '';
            if (data.gateway === 'simulado') {
                metadataForm.classList.add('hidden');
                simForm.classList.remove('hidden');
                setStepState('step-stripe', 'done');
                showMessage(`Orden ${data.orderId} creada.${totalText} Pasarela simulada lista.`, 'info');
                return;
            }

            stripe = Stripe(config.stripeKey);
            elements = stripe.elements({
                clientSecret: data.clientSecret,
                appearance: {
                    theme: 'night',
                    variables: {
                        colorPrimary: '#3b82f6',
                        colorBackground: '#1e293b',
                        colorText: '#f8fafc',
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
            showMessage(`Orden ${data.orderId} creada.${totalText} Ingresa los datos de tu tarjeta en Stripe Sandbox.`, 'info');
        } catch (err) {
            setStepState('step-hkdf', 'error');
            showMessage(err.message, 'error');
            btnInit.disabled = false;
            btnInit.textContent = 'Cifrar orden y continuar al pago';
        }
    });

    stripeForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!stripe || !elements) return;

        btnConfirm.disabled = true;
        btnConfirm.textContent = 'Procesando con Stripe...';
        showMessage('Enviando pago directamente a Stripe Sandbox...', 'info');

        const { error, paymentIntent } = await stripe.confirmPayment({
            elements,
            redirect: 'if_required',
        });

        if (error) {
            showMessage(`Pago rechazado: ${error.message}`, 'error');
            btnConfirm.disabled = false;
            btnConfirm.textContent = 'Pagar ahora';
        } else if (paymentIntent && paymentIntent.status === 'succeeded') {
            if (countdownInterval) clearInterval(countdownInterval);
            paid = true;
            document.getElementById('lock-status').textContent = 'Pagado';
            showMessage(
                `Pago aprobado en Stripe (${paymentIntent.id}). El Webhook confirmara tu orden y disparara la emision de un boleto por asiento en el Modulo 4.`,
                'success'
            );
            btnConfirm.textContent = 'Pago completado';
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
            seat.textContent = `Asiento ${t.seatId}`;
            const right = document.createElement('code');
            right.textContent = t.ticketId ? `Boleto ${t.ticketId}` : `Sin boleto (M4 ${t.httpStatus ?? '—'} ${t.status ?? ''})`;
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
            const link = document.createElement('a');
            link.href = data.walletUrl || config.walletUrl;
            link.textContent = 'Abrir mi Wallet';
            link.style.color = '#60a5fa';
            if (tickets.length && issued === tickets.length) {
                showMessage(`Pago aprobado. Módulo 4 emitió ${issued} boleto${issued > 1 ? 's' : ''}. `, 'success');
            } else if (tickets.length) {
                showMessage(`Pago aprobado, pero Módulo 4 emitió ${issued} de ${tickets.length} boletos. `, 'error');
            } else {
                showMessage(`Pago aprobado. Respuesta del Módulo 4: ${data.m4 ? `${data.m4.httpStatus} ${data.m4.status}` : 'sin envío'}. `, data.m4 && data.m4.ticketId ? 'success' : 'error');
            }
            statusBox.appendChild(link);
            renderTickets(tickets);
        } catch (err) {
            if (err.paymentStatus === 'EXPIRED') {
                resetReservation('Bloqueo vencido');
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
                resetReservation('Liberado por pago rechazado');
                showMessage('Pago rechazado (simulado). Tus asientos fueron liberados; puedes elegir de nuevo.', 'error');
            } else {
                showMessage('Pago rechazado (simulado). El asiento sigue apartado hasta que venza el reloj.', 'error');
            }
        } catch (err) {
            showMessage(err.message, 'error');
        }
    });

    // ---------- Inicio de sesión con el Módulo 1 ----------
    btnInit.disabled = true;
    const loginForm = document.getElementById('login-form');
    if (!config.mockM1 && loginForm) {
        const signIn = async () => {
            const email = document.getElementById('login-email').value.trim();
            const password = document.getElementById('login-password').value;
            const tokens = await m1Request('/auth/login', { email, password });
            accessToken = tokens.access_token;
            loginForm.classList.add('hidden');
            metadataForm.classList.remove('hidden');
            updateSelectionUi();
            showMessage(selected.size
                ? `Sesión iniciada como ${email}. Pulsa «Apartar» para bloquear tus asientos.`
                : `Sesión iniciada como ${email}. Elige de 1 a ${maxSeats} asientos en el mapa.`, 'info');
        };
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            try { await signIn(); } catch (err) { showMessage(err.message, 'error'); }
        });
        document.getElementById('link-register').addEventListener('click', async (e) => {
            e.preventDefault();
            try {
                const email = document.getElementById('login-email').value.trim();
                const password = document.getElementById('login-password').value;
                await m1Request('/auth/register', { email, password, nombre: email.split('@')[0] });
                await signIn();
            } catch (err) {
                showMessage(err.message, 'error');
            }
        });
    }

    startLiveMap();
});
