<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Checkout Seguro | Auditorio Central</title>
    <link rel="stylesheet" href="{{ asset('css/checkout.css') }}">
    @if($gateway === 'stripe')
    <script src="https://js.stripe.com/v3/"></script>
    @endif
</head>
<body>
    <div class="checkout-shell">
        <header class="topbar">
            <div class="brand">
                <span class="brand-dot"></span>
                <span>Auditorio Central</span>
                <span class="badge-module">Módulo 3 · Pagos</span>
            </div>
            <div class="security-pill">
                <span class="lock-icon">🔒</span>
                <span>Túnel ECDH P-256 + PCI-DSS</span>
            </div>
        </header>

        <main class="checkout-grid">
            <section class="card summary-card">
                <div class="card-header">
                    <p class="eyebrow">Resumen de tu reserva</p>
                    <h1 id="event-name">Noche de concierto</h1>
                    <p class="venue" id="event-venue">Auditorio Central</p>
                </div>

                <div class="crypto-panel" style="margin-bottom: 18px;">
                    <div class="seat-map-header">
                        <h3>Selecciona {{ $maxSeats > 1 ? "de 1 a {$maxSeats} asientos" : 'un asiento' }}</h3>
                        <span class="live-indicator" id="live-indicator" data-state="{{ $liveEventId ? 'connecting' : 'off' }}">
                            {{ $liveEventId ? 'Mapa en vivo: conectando…' : 'Mapa estático' }}
                        </span>
                    </div>
                    <div class="seat-legend">
                        <span class="seat-dot seat--free"></span> Libre
                        <span class="seat-dot seat--selected"></span> Elegido
                        <span class="seat-dot seat--mine"></span> Tuyo
                        <span class="seat-dot seat--locked"></span> Apartado
                        <span class="seat-dot seat--sold"></span> Vendido
                    </div>
                    <div class="seat-grid" id="seat-grid">
                        @forelse($asientos as $a)
                            @php
                                $status = in_array($a->status, ['FREE', 'LOCKED', 'SOLD'], true) ? $a->status : 'SOLD';
                                $isSelected = in_array($a->seat_id, $selectedSeats, true);
                                $label = ['FREE' => 'Libre', 'LOCKED' => 'Apartado', 'SOLD' => 'Vendido'][$status];
                            @endphp
                            <button type="button"
                                    class="seat seat--{{ strtolower($status) }}{{ $isSelected ? ' seat--selected' : '' }}"
                                    data-seat-id="{{ $a->seat_id }}"
                                    data-label="{{ $a->label ?? $a->seat_id }}"
                                    data-status="{{ $status }}"
                                    aria-pressed="{{ $isSelected ? 'true' : 'false' }}"
                                    {{ $status === 'FREE' ? '' : 'disabled' }}>
                                <span class="seat-label">{{ $a->label ?? $a->seat_id }}</span>
                                <span class="seat-state">{{ $isSelected ? 'Elegido' : $label }}</span>
                            </button>
                        @empty
                            <p class="subtitle">No hay asientos a la venta en este momento.</p>
                        @endforelse
                    </div>
                    <button type="button" id="btn-reserve" class="btn-primary" style="margin-top: 12px;" disabled>
                        Apartar asientos elegidos
                    </button>
                </div>

                <div class="summary-details">
                    <div class="detail-row">
                        <span>Tiempo restante de bloqueo</span>
                        <strong id="countdown-timer">--:--</strong>
                    </div>
                    <div class="detail-row">
                        <span>ID de Reserva</span>
                        <strong id="reservation-id">Sin apartar</strong>
                    </div>
                    <div class="detail-row">
                        <span>Asientos</span>
                        <strong id="seat-id">{{ collect($asientos)->whereIn('seat_id', $selectedSeats)->pluck('label')->implode(', ') ?: 'Ninguno' }}</strong>
                    </div>
                    <div class="detail-row">
                        <span>Estado del bloqueo</span>
                        <span class="status-tag" id="lock-status">Elige tus asientos</span>
                    </div>
                </div>
                <ul class="seat-breakdown hidden" id="seat-breakdown"></ul>

                <div class="total-box">
                    <span>Total a pagar</span>
                    <div class="total-amount" id="total-amount">$0.00 MXN</div>
                </div>

                <div class="crypto-panel">
                    <h3>Estado del Túnel Criptográfico</h3>
                    <ul class="crypto-steps">
                        <li id="step-ecdh" class="pending">1. Handshake efímero ECDH (P-256)</li>
                        <li id="step-hkdf" class="pending">2. Derivación HKDF-SHA256 + AES-256-GCM</li>
                        <li id="step-stripe" class="pending">3. PaymentIntent y Stripe Element (PCI-DSS)</li>
                    </ul>
                </div>
            </section>

            <section class="card payment-card">
                <h2>Finalizar compra</h2>
                <p class="subtitle">
                    Tus datos personales viajan cifrados punto a punto. Los datos de tu tarjeta se envían directo a Stripe sin pasar por nuestro servidor.
                </p>

                <div class="crypto-panel" style="margin-bottom: 18px;">
                    <h3>Validador de Tarjeta Real (Luhn en Navegador + BIN Lookup)</h3>
                    <div style="display: flex; gap: 8px; margin-bottom: 10px;">
                        <input
                            type="text"
                            id="bin-input"
                            maxlength="19"
                            placeholder="Ingresa los 16 dígitos de la tarjeta"
                            style="flex: 1; background: #0f172a; border: 1px solid rgba(148,163,184,0.2); border-radius: 8px; padding: 8px 12px; color: #f8fafc;"
                        >
                        <button type="button" id="btn-check-bin" class="btn-primary" style="padding: 8px 14px; font-size: 0.85rem;">
                            Validar Tarjeta
                        </button>
                    </div>
                    <div id="bin-result" style="font-size: 0.84rem; color: #94a3b8;">
                        Nota PCI-DSS: Luhn se valida localmente; solo los primeros 6 dígitos (BIN) se consultan para identificar el banco.
                    </div>
                </div>

                @if(!$mockM1)
                <form id="login-form" class="form-block">
                    <p class="subtitle">Inicia sesión con tu cuenta de la boletera (Módulo 1). Tu boleto quedará a tu nombre y aparecerá en tu Wallet.</p>
                    <div class="input-group">
                        <label for="login-email">Correo</label>
                        <input type="email" id="login-email" autocomplete="username" required>
                    </div>
                    <div class="input-group">
                        <label for="login-password">Contraseña</label>
                        <input type="password" id="login-password" autocomplete="current-password" required>
                    </div>
                    <button type="submit" id="btn-login" class="btn-primary">Iniciar sesión</button>
                    <p class="subtitle" style="margin-top:8px;">¿Sin cuenta? <a href="#" id="link-register" style="color:#60a5fa;">Regístrate con estos datos</a></p>
                </form>
                @endif

                <form id="metadata-form" class="form-block{{ $mockM1 ? '' : ' hidden' }}">
                    <div class="input-group">
                        <label for="buyer-name">Nombre completo *</label>
                        <input type="text" id="buyer-name" name="buyer_name" placeholder="Ej. André Ayala" required>
                    </div>
                    <div class="input-group">
                        <label for="buyer-phone">Número de celular *</label>
                        <input type="tel" id="buyer-phone" name="buyer_phone" placeholder="Ej. 5512345678" minlength="10" required>
                    </div>
                    <div class="input-group">
                        <label for="buyer-email">Correo electrónico para recibir tu boleto *</label>
                        <input type="email" id="buyer-email" name="buyer_email" placeholder="ejemplo@correo.com" required>
                    </div>
                    <button type="submit" id="btn-init-payment" class="btn-primary">
                        Cifrar orden y continuar al pago
                    </button>
                </form>

                <form id="stripe-form" class="form-block hidden">
                    <div id="payment-element"></div>
                    <button type="submit" id="btn-confirm-payment" class="btn-primary">
                        Pagar ahora
                    </button>
                </form>

                <form id="simulated-form" class="form-block hidden">
                    <p class="subtitle">Pasarela simulada (sin Stripe): elige el resultado del cargo.</p>
                    <button type="submit" id="btn-sim-approve" class="btn-primary">Aprobar pago</button>
                    <button type="button" id="btn-sim-decline" class="btn-primary" style="margin-top:8px;background:#7f1d1d;">Rechazar pago</button>
                </form>

                <div id="status-message" class="alert hidden"></div>
                <ul id="ticket-list" class="ticket-list hidden"></ul>
            </section>
        </main>
    </div>

    <script>
        window.M3_CONFIG = {
            stripeKey: @json($stripeKey),
            selectedSeats: @json($selectedSeats),
            maxSeats: @json($maxSeats),
            liveEventId: @json($liveEventId),
            wsBase: '/ws/eventos/',
            apiBase: '/api/pagos',
            mockM1: @json($mockM1),
            gateway: @json($gateway),
            authBase: @json($authBase),
            walletUrl: @json($walletUrl)
        };
    </script>
    <script src="{{ asset('js/checkout.js') }}"></script>
</body>
</html>
