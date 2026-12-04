<!DOCTYPE html>
<html lang="es">
<head>
<link rel="icon" type="image/png" sizes="32x32" href="{{ asset('icons/icon-32.png') }}?v=auditorio-1"><link rel="icon" type="image/svg+xml" href="{{ asset('icons/favicon.svg') }}?v=auditorio-1"><link rel="apple-touch-icon" sizes="180x180" href="{{ asset('icons/icon-180.png') }}?v=auditorio-1">
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light dark">
    <meta name="theme-color" content="#f7f8f2" media="(prefers-color-scheme: light)">
    <meta name="theme-color" content="#101110" media="(prefers-color-scheme: dark)">
    <title>Compra tus boletos · {{ $event['name'] }}</title>
    <link rel="stylesheet" href="{{ asset('css/checkout.css') }}">
    <link rel="stylesheet" href="{{ asset('css/experience.css') }}"><link rel="stylesheet" href="{{ asset('css/theme.css') }}">
    @if($gateway === 'stripe')
    <script src="https://js.stripe.com/v3/"></script>
    @endif
</head>
<body>
    {{-- Iconos Lucide (lucide.dev, licencia ISC) como sprite: <svg class="icon"><use href="#i-…"/></svg> --}}
    <svg xmlns="http://www.w3.org/2000/svg" class="sprite" aria-hidden="true">
        <defs>
            <symbol id="i-lock" viewBox="0 0 24 24"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></symbol>
            <symbol id="i-shield-check" viewBox="0 0 24 24"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></symbol>
            <symbol id="i-circle-check" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></symbol>
            <symbol id="i-circle-x" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></symbol>
            <symbol id="i-triangle-alert" viewBox="0 0 24 24"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></symbol>
            <symbol id="i-landmark" viewBox="0 0 24 24"><line x1="3" x2="21" y1="22" y2="22"/><line x1="6" x2="6" y1="18" y2="11"/><line x1="10" x2="10" y1="18" y2="11"/><line x1="14" x2="14" y1="18" y2="11"/><line x1="18" x2="18" y1="18" y2="11"/><polygon points="12 2 20 7 4 7"/></symbol>
            <symbol id="i-credit-card" viewBox="0 0 24 24"><rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" x2="22" y1="10" y2="10"/></symbol>
            <symbol id="i-globe" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></symbol>
            <symbol id="i-ticket" viewBox="0 0 24 24"><path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="M13 5v2"/><path d="M13 17v2"/><path d="M13 11v2"/></symbol>
            <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></symbol>
            <symbol id="i-calendar" viewBox="0 0 24 24"><path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/></symbol>
            <symbol id="i-map-pin" viewBox="0 0 24 24"><path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/></symbol>
            <symbol id="i-wallet" viewBox="0 0 24 24"><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/></symbol>
            <symbol id="i-arrow-left" viewBox="0 0 24 24"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></symbol>
        </defs>
    </svg>

    <div class="checkout-shell">
        <header class="topbar">
            <a class="brand" href="/">
                <span class="brand-mark" aria-hidden="true">a↗</span>
                <span>AUDITORIO<sup>®</sup></span>
            </a>
            <span class="security-pill">
                <svg class="icon" aria-hidden="true"><use href="#i-lock"/></svg>
                Compra protegida
            </span>
        </header>

        <div class="checkout-intro"><p class="eyebrow">TU PRÓXIMO «YO ESTUVE AHÍ».</p><h1>ENCUENTRA<br><em>TU LUGAR.</em></h1><a href="/wallet/" class="wallet-shortcut">Abrir mi Wallet ↗</a></div>
        {{-- Avance de la compra: el paso actual se marca con aria-current. --}}
        <ol class="stepper" id="stepper" aria-label="Pasos de la compra">
            <li data-for="asientos" aria-current="step"><span class="dot">1</span> <span class="step-name">Asientos</span></li>
            @if(!$mockM1)<li data-for="cuenta"><span class="dot">2</span> <span class="step-name">Cuenta</span></li>@endif
            <li data-for="pago"><span class="dot">{{ $mockM1 ? 2 : 3 }}</span> <span class="step-name">Pago</span></li>
            <li data-for="listo"><span class="dot">{{ $mockM1 ? 3 : 4 }}</span> <span class="step-name">Listo</span></li>
        </ol>

        <main class="checkout-grid">
            <div class="steps">
                {{-- Paso: asientos --}}
                <section class="card step" data-step="asientos">
                    <div class="step-head">
                        <h1>Elige tus asientos</h1>
                        <span class="live-indicator" id="live-indicator" data-state="{{ $liveEventId ? 'connecting' : 'off' }}">
                            {{ $liveEventId ? 'Conectando…' : 'Mapa estático' }}
                        </span>
                    </div>
                    <p class="hint">Toca hasta {{ $maxSeats }} {{ $maxSeats > 1 ? 'asientos libres' : 'asiento libre' }}. El mapa se actualiza solo cuando otras personas compran.</p>

                    <div class="stage" aria-hidden="true"><span>EL MOMENTO PASA AQUÍ</span><strong>ESCENARIO</strong></div>
                    <div class="seat-legend">
                        <span><span class="seat-dot seat--free"></span> Libre</span>
                        <span><span class="seat-dot seat--selected"></span> Tu elección</span>
                        <span><span class="seat-dot seat--mine"></span> Apartado para ti</span>
                        <span><span class="seat-dot seat--locked"></span> Apartado</span>
                        <span><span class="seat-dot seat--sold"></span> Vendido</span>
                    </div>
                    <div class="seat-map-scroll" role="region" aria-label="Mapa del auditorio, desplaza horizontalmente para ver todos los lugares" tabindex="0"><div class="seat-grid" id="seat-grid">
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
                                    data-amount-minor="{{ $a->amount_minor ?? '' }}"
                                    data-currency="{{ $a->currency ?? 'MXN' }}"
                                    data-zone="{{ $a->zone ?? '' }}"
                                    aria-pressed="{{ $isSelected ? 'true' : 'false' }}"
                                    aria-label="Asiento {{ $a->label ?? $a->seat_id }}, {{ strtolower($label) }}"
                                    {{ $status === 'FREE' ? '' : 'disabled' }}>
                                <span class="seat-label">{{ $a->label ?? $a->seat_id }}</span>
                                <span class="seat-state">{{ $isSelected ? 'Elegido' : $label }}</span>
                            </button>
                        @empty
                            <p class="hint">Por ahora no hay asientos a la venta.</p>
                        @endforelse
                    </div></div>
                    <p class="map-help">Cada fila conserva su lugar. Desliza el mapa para recorrerlo; también puedes usar las flechas del teclado.</p>
                    <div class="step-actions seat-selection-actions">
                        <div class="selection-price" role="status" aria-live="polite" aria-atomic="true">
                            <span id="selection-count">Sin asientos seleccionados</span>
                            <strong><span id="selection-total">$0.00</span> <small>MXN</small></strong>
                        </div>
                        <button type="button" id="btn-reserve" class="btn-primary" disabled>Elige al menos un asiento</button>
                    </div>
                </section>

                {{-- Paso: cuenta (solo con M1 real) --}}
                @if(!$mockM1)
                <section class="card step hidden" data-step="cuenta">
                    <button type="button" class="back-link" data-back="asientos"><svg class="icon" aria-hidden="true"><use href="#i-arrow-left"/></svg> Cambiar asientos</button>
                    <h1 id="account-title">Inicia sesión</h1>
                    <p class="hint" id="account-hint">Tus boletos quedan a tu nombre y aparecen en tu Wallet.</p>
                    <form id="login-form" class="form-block">
                        <div class="input-group hidden" id="name-group">
                            <label for="login-name">Tu nombre</label>
                            <input type="text" id="login-name" class="field" autocomplete="name" placeholder="Como aparecerá en tus boletos">
                        </div>
                        <div class="input-group">
                            <label for="login-email">Correo</label>
                            <input type="email" id="login-email" class="field" autocomplete="username" required>
                        </div>
                        <div class="input-group">
                            <label for="login-password">Contraseña</label>
                            <input type="password" id="login-password" class="field" autocomplete="current-password" required>
                            <small class="field-hint hidden" id="password-hint">Usa al menos 8 caracteres; evita contraseñas comunes.</small>
                        </div>
                        <button type="submit" id="btn-login" class="btn-primary">Iniciar sesión y continuar</button>
                    </form>
                    <p class="switch-mode">
                        <span id="switch-text">¿Primera vez aquí?</span>
                        <a href="#" id="link-register" class="text-link">Crea tu cuenta</a>
                    </p>
                </section>
                @endif

                {{-- Paso: pago --}}
                <section class="card step hidden" data-step="pago">
                    <button type="button" class="back-link" id="btn-cancel-order"><svg class="icon" aria-hidden="true"><use href="#i-arrow-left"/></svg> Cambiar asientos</button>
                    <h1>Datos y pago</h1>
                    <p class="hint">Tus datos viajan cifrados. Te enviaremos tus boletos a este correo.</p>

                    <form id="metadata-form" class="form-block">
                        <div class="input-group">
                            <label for="buyer-name">Nombre completo</label>
                            <input type="text" id="buyer-name" class="field" name="buyer_name" placeholder="Ej. André Ayala" autocomplete="name" required>
                        </div>
                        <div class="field-row">
                            <div class="input-group">
                                <label for="buyer-phone">Celular</label>
                                <input type="tel" id="buyer-phone" class="field" name="buyer_phone" placeholder="10 dígitos" minlength="10" autocomplete="tel" required>
                            </div>
                            <div class="input-group">
                                <label for="buyer-email">Correo</label>
                                <input type="email" id="buyer-email" class="field" name="buyer_email" placeholder="ejemplo@correo.com" autocomplete="email" required>
                            </div>
                        </div>
                        <button type="submit" id="btn-init-payment" class="btn-primary">Continuar al pago</button>
                    </form>

                    <form id="stripe-form" class="form-block hidden">
                        <div id="payment-element"></div>
                        <button type="submit" id="btn-confirm-payment" class="btn-primary">Pagar ahora</button>
                    </form>

                    <form id="simulated-form" class="form-block hidden">
                        <div class="notice">
                            <svg class="icon" aria-hidden="true"><use href="#i-credit-card"/></svg>
                            <span>Pago de prueba: no se cobra dinero. Elige qué resultado quieres ver.</span>
                        </div>
                        <button type="submit" id="btn-sim-approve" class="btn-primary">Aprobar pago</button>
                        <button type="button" id="btn-sim-decline" class="btn-danger">Rechazar pago</button>
                    </form>

                    <details class="extra">
                        <summary>Revisar una tarjeta antes de pagar (opcional)</summary>
                        <div class="inline-form">
                            <input type="text" id="bin-input" class="field" maxlength="19" inputmode="numeric"
                                   placeholder="Número de tarjeta" aria-label="Número de tarjeta">
                            <button type="button" id="btn-check-bin" class="btn-secondary">Revisar</button>
                        </div>
                        <div id="bin-result" class="bin-result">
                            Se comprueba en tu navegador; solo los primeros 6 dígitos se consultan para identificar al banco.
                        </div>
                    </details>
                </section>

                {{-- Paso: listo --}}
                <section class="card step hidden" data-step="listo">
                    <div class="done-mark"><svg class="icon" aria-hidden="true"><use href="#i-circle-check"/></svg></div>
                    <h1 id="done-title">Tus boletos están listos</h1>
                    <p class="hint" id="done-hint">Ábrelos en tu Wallet con la misma cuenta. En la entrada muestra el código QR.</p>
                    <ul id="ticket-list" class="ticket-list"></ul>
                    <div class="step-actions">
                        <a id="wallet-link" class="btn-primary btn-link" href="{{ $walletUrl }}">
                            <svg class="icon" aria-hidden="true"><use href="#i-wallet"/></svg> Ver mis boletos en la Wallet
                        </a>
                        <a class="btn-secondary btn-link" href="{{ route('checkout.show') }}">Comprar más boletos</a>
                    </div>
                </section>

                <div id="status-message" class="alert hidden" role="status" aria-live="polite"></div>
            </div>

            {{-- Resumen fijo de la orden --}}
            <aside class="card summary" aria-label="Tu orden">
                <h2 id="event-name">{{ $event['name'] }}</h2>
                <ul class="event-meta">
                    @if(!empty($event['when']))<li><svg class="icon" aria-hidden="true"><use href="#i-calendar"/></svg> {{ $event['when'] }}</li>@endif
                    <li><svg class="icon" aria-hidden="true"><use href="#i-map-pin"/></svg> <span id="event-venue">{{ $event['venue'] }}</span></li>
                </ul>

                <div class="timer hidden" id="timer-box">
                    <svg class="icon" aria-hidden="true"><use href="#i-clock"/></svg>
                    <span>Tienes <strong id="countdown-timer">--:--</strong> para pagar</span>
                </div>

                <div class="order-seats">
                    <span class="order-label">Asientos</span>
                    <strong id="seat-id">{{ collect($asientos)->whereIn('seat_id', $selectedSeats)->pluck('label')->implode(', ') ?: 'Ninguno todavía' }}</strong>
                </div>
                <ul class="seat-breakdown hidden" id="seat-breakdown"></ul>

                <div class="total-box">
                    <span>Total</span>
                    <strong class="total-amount" id="total-amount">$0.00</strong>
                </div>
                <p class="price-note">Precios en MXN. El importe se confirma al apartar tus asientos.</p>
                <p class="order-status" id="lock-status">Aún no apartas asientos</p>

                <details class="extra security">
                    <summary><svg class="icon" aria-hidden="true"><use href="#i-shield-check"/></svg> Cómo protegemos tu compra</summary>
                    <ol class="crypto-steps">
                        <li id="step-ecdh" class="pending">Creamos una llave única para esta compra</li>
                        <li id="step-hkdf" class="pending">Tus datos se cifran antes de salir de tu navegador</li>
                        <li id="step-stripe" class="pending">El pago va directo a la pasarela, no a nuestro servidor</li>
                    </ol>
                    <p class="tech">Reserva: <span id="reservation-id">sin apartar</span></p>
                </details>
            </aside>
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
    <script src="{{ asset('vendor/gsap.min.js') }}"></script>
    <script src="{{ asset('js/seat-map.js') }}"></script>
</body>
</html>
