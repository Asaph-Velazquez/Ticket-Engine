<?php

namespace App\Services\Integrations;

use App\Models\MockAsiento;
use Exception;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;

class M2BookingService
{
    public const LOCK_MINUTES = 3;

    public function __construct(private readonly M2CatalogClient $m2) {}

    /** Asientos para el checkout: simulados (m3_mock_asientos) o del evento a la venta en el Módulo 2. */
    public function listSeats(?string $eventId = null): array
    {
        if (!config('modulo3.mock_m2')) {
            return $this->m2->listSeats($eventId);
        }
        return MockAsiento::orderBy('seat_id')->get()->all();
    }

    /** Máximo de asientos por orden: 6 con M2 real (límite de M2); 1 con los asientos simulados. */
    public function maxSeatsPerOrder(): int
    {
        return config('modulo3.mock_m2') ? 1 : M2CatalogClient::MAX_SEATS;
    }

    /** Evento cuyo mapa en vivo (WebSocket de M2) muestra el checkout; null con M2 simulado. */
    /** Nombre y recinto del evento a la venta, para mostrarlos antes de apartar. */
    public function eventSummary(?string $eventId = null): array
    {
        if (config('modulo3.mock_m2')) {
            return ['name' => 'Noche de concierto', 'venue' => 'Auditorio Central', 'when' => '1 de enero de 2030, 19:00'];
        }
        try {
            $e = $this->m2->eventoActivo($eventId);
        } catch (\Throwable $ex) {
            report($ex);
            $e = null;
        }
        $when = null;
        if (!empty($e['fecha']) && !empty($e['hora_inicio'])) {
            try {
                $when = \Carbon\Carbon::parse("{$e['fecha']} {$e['hora_inicio']}")
                    ->locale('es')->translatedFormat('j \d\e F \d\e Y, H:i');
            } catch (\Throwable $ex) {
                $when = null;
            }
        }
        return ['name' => $e['nombre'] ?? 'Evento', 'venue' => config('modulo3.m2.recinto'), 'when' => $when];
    }

    public function liveEventId(?string $eventId = null): ?string
    {
        if (config('modulo3.mock_m2')) {
            return null;
        }
        try {
            return $this->m2->eventoActivo($eventId)['id'] ?? null;
        } catch (\Throwable $e) {
            report($e);
            return null;
        }
    }

    /**
     * Aparta de 1 a maxSeatsPerOrder() asientos en un solo bloqueo.
     *
     * @param string[] $seatIds
     */
    public function lockSeats(array $seatIds, string $buyerId, ?string $authHeader = null, ?string $eventId = null): array
    {
        $seatIds = array_values(array_unique($seatIds));
        $max = $this->maxSeatsPerOrder();
        if (count($seatIds) < 1 || count($seatIds) > $max) {
            throw new Exception($max === 1
                ? 'Con los asientos simulados solo se puede comprar un asiento por orden.'
                : "Elige de 1 a {$max} asientos.", 400);
        }
        if (!config('modulo3.mock_m2')) {
            return $this->m2->lockSeats($seatIds, $buyerId, $authHeader, $eventId);
        }
        return $this->lockSeatAtomically($seatIds[0], $buyerId, $authHeader);
    }

    public function lockSeatAtomically(string $seatId, string $buyerId, ?string $authHeader = null): array
    {
        if (!config('modulo3.mock_m2')) {
            return $this->m2->lockSeat($seatId, $buyerId, $authHeader);
        }
        return DB::transaction(function () use ($seatId, $buyerId) {
            $asiento = MockAsiento::where('seat_id', $seatId)
                ->lockForUpdate()
                ->first();

            if (!$asiento) {
                throw new Exception("El asiento {$seatId} no existe.", 404);
            }

            if ($asiento->status === 'LOCKED' && $asiento->locked_until && $asiento->locked_until->getTimestamp() <= time()) {
                $asiento->update([
                    'status' => 'FREE',
                    'reservation_id' => null,
                    'locked_by' => null,
                    'locked_until' => null,
                ]);
            }

            if ($asiento->status === 'SOLD') {
                throw new Exception("El asiento {$seatId} ya fue vendido.", 409);
            }

            if ($asiento->status === 'LOCKED' && $asiento->locked_by !== $buyerId) {
                throw new Exception("El asiento {$seatId} esta ocupado temporalmente por otro comprador.", 409);
            }

            if ($asiento->status === 'LOCKED' && $asiento->locked_by === $buyerId) {
                return $this->formatReservation($asiento);
            }

            $reservationId = 'res_' . Str::ulid();
            $expiresAt = now()->addMinutes(self::LOCK_MINUTES);

            $asiento->update([
                'status' => 'LOCKED',
                'reservation_id' => $reservationId,
                'locked_by' => $buyerId,
                'locked_until' => $expiresAt,
            ]);

            Log::channel('crypto_tunnel')->info(
                "\n[BLOQUEO ATOMICO M2] Asiento {$seatId} apartado para {$buyerId} por " . self::LOCK_MINUTES . " minutos ({$reservationId})"
            );

            return $this->formatReservation($asiento->fresh());
        });
    }

    public function getActiveReservation(string $reservationId, string $buyerId): array
    {
        if (!config('modulo3.mock_m2')) {
            return $this->m2->reservation($reservationId, $buyerId);
        }
        if (config('modulo3.mock_m2')) {
            $asiento = MockAsiento::where('reservation_id', $reservationId)->first();

            if (!$asiento) {
                throw new Exception('La reserva no existe o ya fue liberada.');
            }

            if ($asiento->status === 'SOLD') {
                throw new Exception('Esta reserva ya fue pagada.');
            }

            if ($asiento->locked_until && $asiento->locked_until->getTimestamp() <= time()) {
                $asiento->update([
                    'status' => 'FREE',
                    'reservation_id' => null,
                    'locked_by' => null,
                    'locked_until' => null,
                ]);
                throw new Exception('El tiempo de retencion del asiento expiro. El asiento fue liberado.');
            }

            if ($asiento->locked_by !== $buyerId) {
                throw new Exception('Esta reserva pertenece a otro comprador.');
            }

            return $this->formatReservation($asiento);
        }

        $url = rtrim(config('modulo3.services.m2_api_url'), '/') . "/reservations/{$reservationId}";
        $response = Http::timeout(5)->get($url, ['buyerId' => $buyerId]);

        if ($response->failed()) {
            throw new Exception('La reserva no existe, expiro o no pertenece al comprador.');
        }

        return $response->json();
    }

    /** $asientoId: asiento de M2 dentro del bloqueo $reservationId (null = el único/primero). */
    public function markSeatAsSold(string $reservationId, ?string $ticketId = null, ?string $asientoId = null): bool
    {
        if (!config('modulo3.mock_m2')) {
            return $ticketId ? $this->m2->markSold($reservationId, $ticketId, $asientoId) : false;
        }
        if (config('modulo3.mock_m2')) {
            MockAsiento::where('reservation_id', $reservationId)->update([
                'status' => 'SOLD',
                'locked_until' => null,
            ]);
            Log::channel('crypto_tunnel')->info("\n[VENTA CONFIRMADA M2] Reserva {$reservationId} marcada como VENDIDA (SOLD).");
        }
        return true;
    }

    public function releaseSeatByReservation(string $reservationId, string $reason = 'expired', ?string $buyerId = null): void
    {
        if (!config('modulo3.mock_m2')) {
            $this->m2->release($reservationId, $reason, $buyerId);
            return;
        }
        if (config('modulo3.mock_m2')) {
            $asiento = MockAsiento::where('reservation_id', $reservationId)
                ->where('status', 'LOCKED')
                ->first();

            if ($asiento) {
                $asiento->update([
                    'status' => 'FREE',
                    'reservation_id' => null,
                    'locked_by' => null,
                    'locked_until' => null,
                ]);
                Log::channel('crypto_tunnel')->info("\n[ASIENTO LIBERADO M2] Asiento {$asiento->seat_id} vuelve a estar LIBRE (Motivo: {$reason}).");
            }
        }
    }

    public function notifyPaymentFailedOrExpired(array $data): void
    {
        $payload = [
            'event' => 'payment.failed_or_expired',
            'sourceModule' => 'M3_PAYMENTS',
            'targetModule' => 'M2_BOOKING',
            'payload' => [
                'paymentId' => $data['paymentId'],
                'orderId' => $data['orderId'],
                'reservationId' => $data['reservationId'],
                'eventId' => $data['eventId'],
                'seatId' => $data['seatId'],
                'paymentStatus' => $data['paymentStatus'],
                'failureReason' => $data['failureReason'],
                'occurredAt' => now()->utc()->toIso8601String(),
            ],
        ];

        if (config('modulo3.mock_m2')) {
            if ($data['paymentStatus'] === 'EXPIRED') {
                $this->releaseSeatByReservation($data['reservationId'], $data['failureReason']);
            }
            Log::info('[MOCK -> M2_BOOKING] Notificacion de fallo/expiracion:', $payload);
            Log::channel('crypto_tunnel')->info("\n[WEBHOOK -> M2] Pago {$data['paymentStatus']} ({$data['failureReason']}). Si fue por fondos insuficientes, el asiento sigue retenido hasta que venza el reloj.");
            return;
        }

        // M2 real: cualquier fallo o expiración libera el bloqueo exacto de esta compra.
        Log::info('[M3 -> M2_BOOKING] Notificacion de fallo/expiracion:', $payload);
        $this->m2->release($data['reservationId'], strtolower($data['paymentStatus']) . ':' . $data['failureReason']);
    }

    /**
     * Detalle de evento y asiento que M4 necesita para emitir el boleto
     * (contrato POST /webhooks/reservations/confirmed). Con M2 simulado sale del asiento mock.
     */
    public function ticketingDetails(string $reservationId, string $eventId, string $seatId): array
    {
        if (!config('modulo3.mock_m2') && ($real = $this->m2->ticketingDetails($reservationId))) {
            return $real;
        }
        $asiento = MockAsiento::where('reservation_id', $reservationId)->first();
        $base = $asiento ? $this->formatReservation($asiento) : [
            'eventName' => 'Noche de concierto',
            'venue' => 'Auditorio Central',
            'eventStartsAt' => '2030-01-01T19:00:00Z',
            'eventEndsAt' => '2030-01-01T22:00:00Z',
        ];

        return [
            'reservationId' => $reservationId,
            'eventId' => $eventId,
            'seatId' => $seatId,
            'eventName' => $base['eventName'],
            'venue' => $base['venue'],
            'eventStartsAt' => $base['eventStartsAt'],
            'eventEndsAt' => $base['eventEndsAt'],
        ];
    }

    private function formatReservation(MockAsiento $asiento): array
    {
        $remainingSeconds = $asiento->locked_until
            ? max(0, $asiento->locked_until->getTimestamp() - time())
            : 0;

        return [
            'reservationId' => $asiento->reservation_id,
            'buyerId' => $asiento->locked_by,
            'status' => $asiento->status,
            'amountMinor' => $asiento->amount_minor,
            'currency' => $asiento->currency,
            'eventId' => $asiento->event_id,
            'seatId' => $asiento->seat_id,
            'seats' => [[
                'n' => 1,
                'reservationId' => $asiento->reservation_id,
                'asientoId' => $asiento->seat_id,
                'seatId' => $asiento->seat_id,
                'zona' => null,
                'amountMinor' => (int) $asiento->amount_minor,
            ]],
            'eventName' => 'Noche de concierto',
            'venue' => 'Auditorio Central',
            'eventStartsAt' => '2030-01-01T19:00:00Z',
            'eventEndsAt' => '2030-01-01T22:00:00Z',
            'expiresAt' => $asiento->locked_until?->toIso8601String(),
            'remainingSeconds' => $remainingSeconds,
        ];
    }
}
