<?php

$useMocks = filter_var(env('M3_USE_MOCKS', true), FILTER_VALIDATE_BOOLEAN);
$flag = fn (string $name) => filter_var(env($name, $useMocks), FILTER_VALIDATE_BOOLEAN);

return [
    // Valor general (compatibilidad). Cada integración puede activarse por separado:
    'use_mocks' => $useMocks,
    // M1: si es false se valida el JWT ES256 real contra el JWKS del Módulo 1.
    'mock_m1' => $flag('M3_MOCK_M1'),
    // M2: si es true se usan los asientos simulados (m3_mock_asientos) y M3 actúa
    //     como sustituto de M2 al enviar a M4 el detalle de evento y asiento.
    'mock_m2' => $flag('M3_MOCK_M2'),
    // M4: si es false se envían los webhooks firmados con HMAC al Ticket Engine.
    'mock_m4' => $flag('M3_MOCK_M4'),

    // stripe = PaymentIntent real en Stripe Sandbox (requiere llaves y webhook).
    // simulado = pasarela local para la integración sin llaves de Stripe.
    'payment_gateway' => env('M3_PAYMENT_GATEWAY', 'stripe'),

    'stripe' => [
        'key' => env('STRIPE_KEY'),
        'secret' => env('STRIPE_SECRET'),
        'webhook_secret' => env('STRIPE_WEBHOOK_SECRET'),
    ],

    'jwt' => [
        // Deben coincidir con JWT_ISSUER / JWT_AUDIENCE del Módulo 1.
        'issuer' => env('M1_JWT_ISSUER', 'https://auth.boletera.local'),
        'audience' => env('M1_JWT_AUDIENCE', 'boletera-api'),
    ],

    'services' => [
        'm1_jwks_url' => env('M1_JWKS_URL', 'http://localhost:8001/.well-known/jwks.json'),
        'm2_api_url' => env('M2_API_URL', 'http://localhost:8002/api'),
        // Raíz del Ticket Engine (sin /api): los webhooks viven en /webhooks/...
        'm4_base_url' => env('M4_BASE_URL', 'http://localhost:8084'),
        'wallet_url' => env('M5_WALLET_URL', '/wallet/'),
    ],

    // Módulo 2 real (services/catalog). La llave interna viene de M2_INTERNAL_API_KEY o *_FILE.
    'm2' => [
        'internal_key' => env('M2_INTERNAL_API_KEY') ?: (is_readable((string) env('M2_INTERNAL_API_KEY_FILE'))
            ? trim(file_get_contents(env('M2_INTERNAL_API_KEY_FILE'))) : null),
        // Vacío = primer evento PUBLICADO de la cartelera de M2.
        'evento_id' => env('M2_EVENTO_ID'),
        // M2 no guarda recinto; M4 lo exige en el boleto.
        'recinto' => env('M2_RECINTO', 'Auditorio ESCOM'),
        'zona_horaria' => env('M2_ZONA_HORARIA', 'America/Mexico_City'),
    ],

    // Secretos HMAC compartidos con M4 (texto UTF-8). Se leen de archivo si existe *_FILE.
    'm4_hmac' => [
        'payment' => env('M4_PAYMENT_HMAC_SECRET') ?: (is_readable((string) env('M4_PAYMENT_HMAC_SECRET_FILE'))
            ? trim(file_get_contents(env('M4_PAYMENT_HMAC_SECRET_FILE'))) : null),
        'reservation' => env('M4_RESERVATION_HMAC_SECRET') ?: (is_readable((string) env('M4_RESERVATION_HMAC_SECRET_FILE'))
            ? trim(file_get_contents(env('M4_RESERVATION_HMAC_SECRET_FILE'))) : null),
    ],
];
