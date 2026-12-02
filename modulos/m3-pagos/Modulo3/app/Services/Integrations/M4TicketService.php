<?php

namespace App\Services\Integrations;

use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;

/**
 * Emisión del boleto en el Módulo 4 (Ticket Engine).
 *
 * Contrato de M4 (docs/backend-contract.md): dos mensajes con el mismo reservationId,
 * en cualquier orden, cada uno firmado con su propio secreto:
 *   firma = hex(HMAC-SHA256(secreto, timestamp + "." + bytes_exactos_del_body))
 *   - M3: POST /webhooks/payments/confirmed     X-Payment-Timestamp / X-Payment-Signature
 *   - M2: POST /webhooks/reservations/confirmed X-Reservation-Timestamp / X-Reservation-Signature
 * El M2 real (services/catalog) envía su mensaje a M4 al bloquear el asiento. Solo con M2 simulado
 * (M3_MOCK_M2=true) M3 envía también el mensaje de reserva, firmado con el secreto de reservas.
 */
class M4TicketService
{
    public function notifyPaymentConfirmed(array $data, ?array $reservationDetails = null): ?array
    {
        $payload = [
            'event' => 'payment.confirmed',
            'sourceModule' => 'M3_PAYMENTS',
            'targetModule' => 'M4_TICKET_ISSUANCE',
            'payload' => [
                'paymentId' => $data['paymentId'],
                'orderId' => $data['orderId'],
                'reservationId' => $data['reservationId'],
                'buyerId' => $data['buyerId'],
                'amountMinor' => (int) $data['amountMinor'],
                'currency' => $data['currency'],
                'paymentStatus' => 'PAID',
                'paidAt' => $data['paidAt'],
            ],
        ];

        if (config('modulo3.mock_m4')) {
            Log::info('[MOCK -> M4_TICKET_ISSUANCE] Emisión de boleto disparada:', $payload);
            return null;
        }

        $result = null;
        if ($reservationDetails !== null && config('modulo3.mock_m2')) {
            // Con M2 simulado, M3 envía también el detalle de evento y asiento. El M2 real lo manda
            // él mismo a M4 al confirmar el bloqueo (reservationId = jti del lock_token).
            $result = $this->post('/webhooks/reservations/confirmed', $reservationDetails, 'X-Reservation',
                config('modulo3.m4_hmac.reservation'));
        }

        $paymentResult = $this->post('/webhooks/payments/confirmed', $payload, 'X-Payment',
            config('modulo3.m4_hmac.payment'));

        return $paymentResult ?? $result;
    }

    private function post(string $path, array $body, string $prefix, ?string $secret): ?array
    {
        if (!$secret) {
            Log::error("[M3 -> M4] Falta el secreto HMAC para {$path}; no se envía.");
            return null;
        }

        $bytes = json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        $timestamp = (string) time();
        $signature = hash_hmac('sha256', $timestamp . '.' . $bytes, $secret);
        $url = rtrim(config('modulo3.services.m4_base_url'), '/') . $path;

        try {
            $response = Http::timeout(10)
                ->withHeaders([
                    "{$prefix}-Timestamp" => $timestamp,
                    "{$prefix}-Signature" => $signature,
                ])
                ->withBody($bytes, 'application/json')
                ->post($url);
        } catch (\Throwable $e) {
            Log::error("[M3 -> M4] {$path} sin respuesta: {$e->getMessage()}");
            return null;
        }

        $json = $response->json() ?? [];
        $ticketId = $json['ticket']['ticketId'] ?? null;
        Log::channel('crypto_tunnel')->info(
            "\n[WEBHOOK -> M4] {$path} -> HTTP {$response->status()} " . ($json['status'] ?? ($json['code'] ?? '')) .
            ($ticketId ? " | boleto {$ticketId}" : '')
        );

        if ($response->status() >= 400) {
            Log::error("[M3 -> M4] {$path} rechazado", ['status' => $response->status(), 'body' => $json]);
        }

        return ['httpStatus' => $response->status()] + $json;
    }
}
