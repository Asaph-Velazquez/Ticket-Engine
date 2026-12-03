<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\OrdenPago;
use App\Models\TransaccionPago;
use App\Services\Crypto\EcdhSessionService;
use App\Services\Integrations\M1AuthService;
use App\Services\Integrations\M2BookingService;
use App\Services\Integrations\M2CatalogClient;
use App\Services\Payments\PaymentOutcomeService;
use Exception;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use Stripe\StripeClient;

class PaymentController extends Controller
{
    public function __construct(
        private readonly M1AuthService $m1Auth,
        private readonly M2BookingService $m2Booking,
        private readonly EcdhSessionService $ecdhService
    ) {}

    public function createSession(Request $request): JsonResponse
    {
        $request->validate([
            'reservationId' => ['required', 'string', 'max:64'],
        ]);

        try {
            $claims = $this->m1Auth->validateBuyerToken($request->header('Authorization'));
            $buyerId = $claims['sub'];

            $reservation = $this->m2Booking->getActiveReservation(
                $request->string('reservationId')->toString(),
                $buyerId
            );

            $sessionData = $this->ecdhService->createSession($buyerId, $reservation['reservationId']);

            return response()->json([
                'status' => 'ok',
                'session' => $sessionData,
                'reservationSummary' => [
                    'reservationId' => $reservation['reservationId'],
                    'eventName' => $reservation['eventName'],
                    'venue' => $reservation['venue'],
                    'seatId' => $reservation['seatId'],
                    'seats' => $this->publicSeats($reservation),
                    'amountMinor' => $reservation['amountMinor'],
                    'currency' => $reservation['currency'],
                    'expiresAt' => $reservation['expiresAt'],
                    'remainingSeconds' => $reservation['remainingSeconds'] ?? 180,
                ],
            ]);
        } catch (Exception $e) {
            return response()->json([
                'status' => 'error',
                'message' => $e->getMessage(),
            ], 400);
        }
    }

    public function createIntent(Request $request): JsonResponse
    {
        $request->validate([
            'sessionId' => ['required', 'string'],
            'clientPublicKey' => ['required', 'string'],
            'iv' => ['required', 'string'],
            'ciphertext' => ['required', 'string'],
        ]);

        try {
            $claims = $this->m1Auth->validateBuyerToken($request->header('Authorization'));
            $buyerId = $claims['sub'];

            $decrypted = $this->ecdhService->decryptOrderMetadata(
                $request->string('sessionId')->toString(),
                $request->string('clientPublicKey')->toString(),
                $request->string('iv')->toString(),
                $request->string('ciphertext')->toString(),
                $buyerId
            );

            $metadata = $decrypted['metadata'];
            $reservationId = $decrypted['reservation_id'];

            if (OrdenPago::where('reservation_id', $reservationId)->where('status', 'PAID')->exists()) {
                throw new Exception('Esta reserva ya fue pagada.');
            }

            $reservation = $this->m2Booking->getActiveReservation($reservationId, $buyerId);

            $orderId = 'ord_' . Str::ulid();
            $paymentId = 'pay_' . Str::ulid();

            $simulated = config('modulo3.payment_gateway') === 'simulado';
            if ($simulated) {
                // Pasarela local: sin Stripe; el pago se confirma con POST /api/pagos/simulado/confirmar.
                $paymentIntent = (object) [
                    'id' => 'pi_sim_' . Str::ulid(),
                    'status' => 'requires_confirmation',
                    'client_secret' => null,
                ];
            } else {
                $stripeSecret = config('modulo3.stripe.secret');
                if (!$stripeSecret || str_contains($stripeSecret, 'aqui_tu_llave')) {
                    throw new Exception('Configura tu STRIPE_SECRET de pruebas en el archivo .env.');
                }
                $stripe = new StripeClient($stripeSecret);
            }

            $paymentIntent = $simulated ? $paymentIntent : $stripe->paymentIntents->create([
                'amount' => $reservation['amountMinor'],
                'currency' => strtolower($reservation['currency']),
                'automatic_payment_methods' => ['enabled' => true],
                'receipt_email' => $metadata['buyerEmail'] ?? null,
                'metadata' => [
                    'order_id' => $orderId,
                    'payment_id' => $paymentId,
                    'reservation_id' => $reservation['reservationId'],
                    'buyer_id' => $buyerId,
                    'event_id' => $reservation['eventId'],
                    'seat_id' => mb_substr($reservation['seatId'], 0, 450),
                    'seat_count' => (string) count($reservation['seats']),
                ],
            ]);

            // Un elemento por asiento (orden del lock_token de M2); el total sale de la verificación de M2.
            $seats = array_map(fn ($s) => [
                'n' => (int) $s['n'],
                'reservationId' => $s['reservationId'],
                'asientoId' => $s['asientoId'],
                'seatId' => $s['seatId'],
                'zona' => $s['zona'] ?? null,
                'amountMinor' => (int) $s['amountMinor'],
            ], $reservation['seats']);

            DB::transaction(function () use ($orderId, $paymentId, $reservation, $buyerId, $metadata, $paymentIntent, $seats) {
                OrdenPago::create([
                    'id' => $orderId,
                    'reservation_id' => $reservation['reservationId'],
                    'buyer_id' => $buyerId,
                    'event_id' => $reservation['eventId'],
                    'seat_id' => mb_substr($reservation['seatId'], 0, 255),
                    'asientos' => $seats,
                    'seat_count' => count($seats),
                    'amount_minor' => $reservation['amountMinor'],
                    'currency' => strtoupper($reservation['currency']),
                    'status' => 'PENDING',
                    'buyer_email' => $metadata['buyerEmail'] ?? null,
                    'expires_at' => $reservation['expiresAt'] ?? now()->utc()->addMinutes(3),
                ]);

                TransaccionPago::create([
                    'id' => $paymentId,
                    'orden_pago_id' => $orderId,
                    'stripe_payment_intent_id' => $paymentIntent->id,
                    'status' => 'PENDING',
                    'gateway_metadata' => [
                        'stripe_status' => $paymentIntent->status,
                        'ecdh_verified' => true,
                    ],
                ]);
            });

            return response()->json([
                'status' => 'ok',
                'orderId' => $orderId,
                'paymentId' => $paymentId,
                'clientSecret' => $paymentIntent->client_secret,
                'gateway' => $simulated ? 'simulado' : 'stripe',
                'amountMinor' => $reservation['amountMinor'],
                'currency' => $reservation['currency'],
                'seats' => $this->publicSeats($reservation),
            ], 201);
        } catch (Exception $e) {
            return response()->json([
                'status' => 'error',
                'message' => $e->getMessage(),
            ], 400);
        }
    }

    /**
     * Pasarela simulada (M3_PAYMENT_GATEWAY=simulado): el comprador dueño de la orden
     * aprueba o rechaza el pago y se ejecuta el mismo flujo que el webhook de Stripe.
     */
    public function confirmSimulated(Request $request, PaymentOutcomeService $outcomes): JsonResponse
    {
        $request->validate([
            'paymentId' => ['required', 'string', 'max:64'],
            'outcome' => ['required', 'in:succeeded,failed'],
        ]);

        if (config('modulo3.payment_gateway') !== 'simulado') {
            return response()->json(['status' => 'error', 'message' => 'La pasarela simulada está deshabilitada.'], 404);
        }

        try {
            $claims = $this->m1Auth->validateBuyerToken($request->header('Authorization'));
            $transaccion = TransaccionPago::find($request->string('paymentId')->toString());
            $orden = $transaccion ? OrdenPago::find($transaccion->orden_pago_id) : null;
            if (!$orden || $orden->buyer_id !== $claims['sub']) {
                return response()->json(['status' => 'error', 'message' => 'Pago no encontrado.'], 404);
            }

            $outcome = $request->string('outcome')->toString();
            $released = !config('modulo3.mock_m2');

            if ($outcome === 'failed') {
                if ($orden->status === 'PAID') {
                    return response()->json(['status' => 'error', 'message' => 'La orden ya fue pagada.'], 409);
                }
                $outcomes->failed($transaccion->stripe_payment_intent_id, 'FAILED', 'simulado_rechazado');
                return response()->json(['status' => 'ok', 'paymentStatus' => 'FAILED', 'released' => $released]);
            }

            if ($orden->status !== 'PAID') {
                if ($orden->status !== 'PENDING') {
                    return response()->json(['status' => 'error', 'message' => 'Esta orden ya no se puede pagar. Aparta tus asientos de nuevo.'], 409);
                }
                if (OrdenPago::where('reservation_id', $orden->reservation_id)->where('status', 'PAID')->exists()) {
                    return response()->json(['status' => 'error', 'message' => 'Esta reserva ya fue pagada en otra orden.'], 409);
                }
                // Justo antes de cobrar se vuelve a verificar el bloqueo con M2: si venció, no se cobra y se libera.
                try {
                    $this->m2Booking->getActiveReservation($orden->reservation_id, $orden->buyer_id);
                } catch (Exception $e) {
                    $outcomes->failed($transaccion->stripe_payment_intent_id, 'EXPIRED', 'bloqueo_no_vigente');
                    return response()->json([
                        'status' => 'error',
                        'paymentStatus' => 'EXPIRED',
                        'message' => 'No se cobró: ' . $e->getMessage(),
                    ], 409);
                }
            }
            // Si la orden ya estaba PAID esto es un reintento: M4 y M2 son idempotentes y se devuelven los mismos boletos.

            $result = $outcomes->succeeded($transaccion->stripe_payment_intent_id);
            $tickets = $result['tickets'] ?? [];

            return response()->json([
                'status' => 'ok',
                'paymentStatus' => 'PAID',
                'orderId' => $orden->id,
                // Primer boleto (compatibilidad con la versión de un asiento y con el smoke test).
                'm4' => $result && isset($result['httpStatus']) ? [
                    'httpStatus' => $result['httpStatus'] ?? null,
                    'status' => $result['status'] ?? ($result['code'] ?? null),
                    'ticketId' => $result['ticket']['ticketId'] ?? null,
                ] : null,
                'tickets' => $tickets,
                'allIssued' => (bool) ($result['allIssued'] ?? false),
                'walletUrl' => config('modulo3.services.wallet_url'),
            ]);
        } catch (Exception $e) {
            return response()->json(['status' => 'error', 'message' => $e->getMessage()], 400);
        }
    }

    public function reserveSeat(Request $request): JsonResponse
    {
        // seatIds: de 1 a 6 asientos en un solo bloqueo de M2. seatId: forma original de un asiento.
        $request->validate([
            'eventId' => ['nullable', 'uuid'],
            'seatIds' => ['required_without:seatId', 'array', 'min:1', 'max:' . M2CatalogClient::MAX_SEATS],
            'seatIds.*' => ['required', 'string', 'max:64', 'distinct'],
            'seatId' => ['required_without:seatIds', 'string', 'max:64'],
        ]);

        try {
            // El encabezado de prueba solo se acepta con M1 simulado.
            $buyerId = config('modulo3.mock_m1') ? $request->header('X-Mock-Buyer-Id') : null;
            if (!$buyerId) {
                $claims = $this->m1Auth->validateBuyerToken($request->header('Authorization'));
                $buyerId = $claims['sub'];
            }

            $seatIds = $request->has('seatIds')
                ? array_map('strval', $request->input('seatIds'))
                : [$request->string('seatId')->toString()];

            $reservation = $this->m2Booking->lockSeats(
                $seatIds,
                $buyerId,
                $request->header('Authorization'),
                $request->input('eventId')
            );

            // Al navegador solo va lo público: nunca el lock_token de M2 (se queda en la caché de M3).
            return response()->json([
                'status' => 'ok',
                'reservation' => [
                    'reservationId' => $reservation['reservationId'],
                    'buyerId' => $reservation['buyerId'],
                    'status' => $reservation['status'],
                    'amountMinor' => $reservation['amountMinor'],
                    'currency' => $reservation['currency'],
                    'eventId' => $reservation['eventId'],
                    'seatId' => $reservation['seatId'],
                    'seats' => $this->publicSeats($reservation),
                    'eventName' => $reservation['eventName'],
                    'venue' => $reservation['venue'],
                    'eventStartsAt' => $reservation['eventStartsAt'],
                    'eventEndsAt' => $reservation['eventEndsAt'],
                    'expiresAt' => $reservation['expiresAt'],
                    'remainingSeconds' => $reservation['remainingSeconds'],
                ],
            ], 200);
        } catch (Exception $e) {
            $code = in_array($e->getCode(), [404, 409, 429], true) ? $e->getCode() : 400;
            return response()->json([
                'status' => 'error',
                'message' => $e->getMessage(),
            ], $code);
        }
    }

    public function expireSeat(Request $request): JsonResponse
    {
        $request->validate([
            'reservationId' => ['required', 'string', 'max:64'],
        ]);

        // Con M2 real solo el dueño del bloqueo puede soltarlo.
        $buyerId = null;
        if (!config('modulo3.mock_m2')) {
            try {
                $buyerId = $this->m1Auth->validateBuyerToken($request->header('Authorization'))['sub'];
            } catch (Exception $e) {
                return response()->json(['status' => 'error', 'message' => $e->getMessage()], 401);
            }
        }
        $this->m2Booking->releaseSeatByReservation(
            $request->string('reservationId')->toString(),
            'timeout_expirado',
            $buyerId
        );

        return response()->json(['status' => 'released']);
    }

    /** Asientos de la reserva sin datos internos (sin lock_token). */
    private function publicSeats(array $reservation): array
    {
        return array_map(fn ($s) => [
            'n' => (int) $s['n'],
            'asientoId' => $s['asientoId'],
            'seatId' => $s['seatId'],
            'zona' => $s['zona'] ?? null,
            'amountMinor' => (int) $s['amountMinor'],
            'reservationId' => $s['reservationId'],
        ], $reservation['seats'] ?? []);
    }

    public function lookupBin(string $bin): JsonResponse
    {
        $cleanBin = preg_replace('/\D/', '', $bin);
        if (strlen($cleanBin) < 6) {
            return response()->json(['status' => 'error', 'message' => 'Escribe al menos los primeros 6 dígitos de la tarjeta.'], 422);
        }

        $bin6 = substr($cleanBin, 0, 6);

        $sandboxBins = [
            '424242' => ['scheme' => 'VISA', 'type' => 'CREDIT', 'tier' => 'CLASSIC', 'bank' => 'Stripe Sandbox (Aprobada)', 'country' => 'United States'],
            '400000' => ['scheme' => 'VISA', 'type' => 'DEBIT', 'tier' => 'STANDARD', 'bank' => 'Stripe Sandbox (Sin fondos / Rechazo)', 'country' => 'United States'],
            '555555' => ['scheme' => 'MASTERCARD', 'type' => 'CREDIT', 'tier' => 'STANDARD', 'bank' => 'Stripe Sandbox', 'country' => 'United States'],
        ];

        if (isset($sandboxBins[$bin6])) {
            $d = $sandboxBins[$bin6];
            Log::channel('crypto_tunnel')->info("\n[VALIDADOR BIN] BIN {$bin6} -> {$d['bank']} | {$d['scheme']} {$d['type']} | {$d['country']}");
            return response()->json(['status' => 'ok', 'bin' => $bin6, 'data' => $d]);
        }

        try {
            $res = Http::withoutVerifying()->timeout(6)->get("https://data.handyapi.com/bin/{$bin6}");
            if ($res->successful() && ($res->json('Status') === 'SUCCESS')) {
                $json = $res->json();
                $result = [
                    'scheme' => strtoupper($json['Scheme'] ?? 'DESCONOCIDA'),
                    'type' => strtoupper($json['Type'] ?? 'DESCONOCIDO'),
                    'tier' => strtoupper($json['CardTier'] ?? 'ESTANDAR'),
                    'bank' => $json['Issuer'] ?: 'Banco emisor no especificado',
                    'country' => $json['Country']['Name'] ?? 'N/A',
                ];

                Log::channel('crypto_tunnel')->info(
                    "\n[VALIDADOR BIN REAL] BIN {$bin6} -> Banco: {$result['bank']} | Red: {$result['scheme']} {$result['type']} ({$result['tier']}) | Pais: {$result['country']}"
                );
                return response()->json(['status' => 'ok', 'bin' => $bin6, 'data' => $result]);
            }
        } catch (Exception $e) {
            //
        }

        try {
            $res = Http::withoutVerifying()->timeout(6)
                ->withHeaders(['Accept-Version' => '3'])
                ->get("https://lookup.binlist.net/{$bin6}");

            if ($res->successful()) {
                $json = $res->json();
                $result = [
                    'scheme' => strtoupper($json['scheme'] ?? 'DESCONOCIDA'),
                    'type' => strtoupper($json['type'] ?? 'DESCONOCIDO'),
                    'tier' => strtoupper($json['brand'] ?? 'ESTANDAR'),
                    'bank' => $json['bank']['name'] ?? 'Banco emisor no especificado',
                    'country' => $json['country']['name'] ?? 'N/A',
                ];

                Log::channel('crypto_tunnel')->info(
                    "\n[VALIDADOR BIN REAL] BIN {$bin6} -> Banco: {$result['bank']} | Red: {$result['scheme']} {$result['type']} | Pais: {$result['country']}"
                );
                return response()->json(['status' => 'ok', 'bin' => $bin6, 'data' => $result]);
            }
        } catch (Exception $e) {
            //
        }

        return response()->json([
            'status' => 'error',
            'message' => 'No encontramos al banco emisor de esta tarjeta.',
        ], 404);
    }
}
