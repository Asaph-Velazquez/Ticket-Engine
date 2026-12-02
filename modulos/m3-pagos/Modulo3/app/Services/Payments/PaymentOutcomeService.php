<?php

namespace App\Services\Payments;

use App\Models\EventoWebhook;
use App\Models\OrdenPago;
use App\Models\TransaccionPago;
use App\Services\Integrations\M2BookingService;
use App\Services\Integrations\M4TicketService;
use Illuminate\Support\Facades\DB;

/**
 * Resultado de un PaymentIntent (Stripe real o pasarela simulada): actualiza la orden,
 * avisa a M2 y dispara la emisión de los boletos en M4 (uno por asiento de la orden).
 */
class PaymentOutcomeService
{
    private const PENDING_RETRIES = 3;
    private const PENDING_RETRY_MS = 1000;

    public function __construct(
        private readonly M2BookingService $m2Booking,
        private readonly M4TicketService $m4Ticket
    ) {}

    /**
     * Emite un boleto por asiento y marca cada asiento VENDIDO en M2. Es seguro repetirlo:
     * M4 devuelve el mismo boleto para el mismo pago (200 replayed) y M2 acepta el mismo ticket_id.
     *
     * @return array|null resultado del primer asiento (httpStatus, status, ticket) + `tickets` con todos;
     *                    null si la orden no existe
     */
    public function succeeded(?string $paymentIntentId, ?EventoWebhook $webhookRecord = null): ?array
    {
        $transaccion = TransaccionPago::where('stripe_payment_intent_id', $paymentIntentId)->first();
        $orden = $transaccion ? OrdenPago::find($transaccion->orden_pago_id) : null;
        if (!$transaccion || !$orden) {
            return null;
        }

        $paidAt = $orden->paid_at ?? now()->utc()->startOfSecond();

        DB::transaction(function () use ($orden, $transaccion, $webhookRecord, $paidAt) {
            $orden->update(['status' => 'PAID', 'paid_at' => $paidAt]);
            $transaccion->update(['status' => 'PAID']);
            $webhookRecord?->update(['processed' => true, 'processed_at' => now()]);
        });

        $items = $orden->seatItems();
        $total = count($items);
        $paidAtIso = $paidAt->copy()->utc()->format('Y-m-d\TH:i:s\Z');
        $tickets = [];
        $first = null;

        foreach ($items as $item) {
            $n = (int) $item['n'];
            $seatPaymentId = OrdenPago::seatPaymentId($transaccion->id, $n, $total);

            // Con M2 real, M2 ya envió a M4 la reserva de cada asiento ("<jti>" o "<jti>:<n>").
            $message = [
                'paymentId' => $seatPaymentId,
                'orderId' => $orden->id,
                'reservationId' => $item['reservationId'],
                'buyerId' => $orden->buyer_id,
                'amountMinor' => (int) $item['amountMinor'],
                'currency' => $orden->currency,
                'paidAt' => $paidAtIso,
            ];
            $details = $this->m2Booking->ticketingDetails($item['reservationId'], $orden->event_id, $item['seatId']);
            $result = $this->m4Ticket->notifyPaymentConfirmed($message, $details);
            // M2 avisa a M4 en segundo plano: si su reserva aún no llegó (202), se reenvía el MISMO pago
            // (M4 es idempotente) para recibir el boleto en cuanto M4 tenga los dos mensajes.
            for ($try = 0; $try < self::PENDING_RETRIES && ($result['httpStatus'] ?? null) === 202; $try++) {
                usleep(self::PENDING_RETRY_MS * 1000);
                $result = $this->m4Ticket->notifyPaymentConfirmed($message, $details);
            }

            $ticketId = $result['ticket']['ticketId'] ?? null;
            // M2 marca VENDIDO definitivo cada asiento con el ticket_id que asignó M4 (UUID).
            $sold = $this->m2Booking->markSeatAsSold($orden->reservation_id, $ticketId, $item['asientoId'] ?? null);

            $first ??= $result;
            $tickets[] = [
                'n' => $n,
                'seatId' => $item['seatId'],
                'reservationId' => $item['reservationId'],
                'paymentId' => $seatPaymentId,
                'amountMinor' => (int) $item['amountMinor'],
                'httpStatus' => $result['httpStatus'] ?? null,
                'status' => $result['status'] ?? ($result['code'] ?? null),
                'replayed' => $result['replayed'] ?? null,
                'ticketId' => $ticketId,
                'sold' => $ticketId ? $sold : false,
            ];
        }

        $metadata = $transaccion->gateway_metadata ?? [];
        $issued = array_values(array_filter(array_column($tickets, 'ticketId')));
        if ($issued) {
            $metadata['m4_ticket_id'] = $issued[0];
            $metadata['m4_tickets'] = array_map(fn ($t) => [
                'seatId' => $t['seatId'],
                'reservationId' => $t['reservationId'],
                'paymentId' => $t['paymentId'],
                'ticketId' => $t['ticketId'],
            ], $tickets);
            $transaccion->update(['gateway_metadata' => $metadata]);
        }

        if ($first === null) {
            return ['tickets' => $tickets];
        }

        return $first + ['tickets' => $tickets, 'allIssued' => count($issued) === $total];
    }

    public function failed(?string $paymentIntentId, string $newStatus, string $reason, ?EventoWebhook $webhookRecord = null): void
    {
        $transaccion = TransaccionPago::where('stripe_payment_intent_id', $paymentIntentId)->first();
        $orden = $transaccion ? OrdenPago::find($transaccion->orden_pago_id) : null;
        if (!$transaccion || !$orden) {
            return;
        }
        if ($orden->status === 'PAID') {
            // Un aviso tardío de fallo nunca deshace una venta ya cobrada ni libera sus asientos.
            $webhookRecord?->update(['processed' => true, 'processed_at' => now()]);
            return;
        }

        DB::transaction(function () use ($orden, $transaccion, $newStatus, $reason, $webhookRecord) {
            $orden->update(['status' => $newStatus]);
            $transaccion->update(['status' => $newStatus, 'failure_reason' => $reason]);
            $webhookRecord?->update(['processed' => true, 'processed_at' => now()]);
        });

        // reservationId de la orden = jti del bloqueo: M2 libera TODOS sus asientos.
        $this->m2Booking->notifyPaymentFailedOrExpired([
            'paymentId' => $transaccion->id,
            'orderId' => $orden->id,
            'reservationId' => $orden->reservation_id,
            'eventId' => $orden->event_id,
            'seatId' => $orden->seat_id,
            'paymentStatus' => $newStatus,
            'failureReason' => $reason,
        ]);
    }
}
