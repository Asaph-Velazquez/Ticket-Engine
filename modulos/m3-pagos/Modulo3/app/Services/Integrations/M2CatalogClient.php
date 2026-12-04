<?php

namespace App\Services\Integrations;

use Carbon\CarbonImmutable;
use Exception;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;

/**
 * Cliente del Módulo 2 real (services/catalog del repositorio sistema-boletos).
 *
 * Contrato de M2 (docs/MODULO-2.md):
 *   - GET  /api/eventos, GET /api/eventos/{id}                    públicos
 *   - POST /api/asientos/bloquear  (JWT del comprador, emitido por M1) -> {lock_token, exp, total_centavos, asientos}
 *   - POST /internal/lock-tokens/verify     (X-Internal-Key)  -> {valid, lock_held, evento, asientos, total_centavos, payload}
 *   - POST /internal/asientos/liberar       (X-Internal-Key)  pago fallido o expirado
 *   - POST /internal/asientos/vendido       (X-Internal-Key)  VENDIDO definitivo con el ticket_id de M4 (uno por asiento)
 *
 * Un bloqueo de M2 agrupa de 1 a 6 asientos (todo o nada) bajo un solo lock_token:
 *   - reservationId de la orden = jti del lock_token (UUID).
 *   - reservationId de cada asiento en M4 = jti (un asiento) o "<jti>:<n>" (varios), n = 1.. en el
 *     orden de los asiento_ids ORDENADOS del lock_token: es exactamente lo que M2 envía a M4 (app/m4.py).
 * El lock_token se guarda en caché del lado de M3; nunca se entrega al navegador.
 */
class M2CatalogClient
{
    private const CURRENCY = 'MXN';
    public const MAX_SEATS = 6;

    public function listSeats(?string $eventId = null): array
    {
        $evento = $this->eventoActivo($eventId);
        if (!$evento) {
            return [];
        }
        $detalle = $this->http()->get("/api/eventos/{$evento['id']}")->throw()->json();
        $estado = ['DISPONIBLE' => 'FREE', 'BLOQUEADO' => 'LOCKED', 'VENDIDO' => 'SOLD'];
        $zonas = collect($detalle['zonas'] ?? [])->keyBy('id');

        return collect($detalle['asientos'] ?? [])
            ->sortBy(fn ($a) => sprintf('%-2s%04d', $a['fila'], $a['numero']))
            ->map(fn ($a) => (object) [
                'seat_id' => $a['id'],
                'label' => "{$a['fila']}-{$a['numero']}",
                'status' => $estado[$a['estado']] ?? 'SOLD',
                'amount_minor' => $zonas->get($a['zona_id'])['precio_centavos'] ?? null,
                'currency' => 'MXN',
                'zone' => $zonas->get($a['zona_id'])['nombre'] ?? null,
            ])->values()->all();
    }

    public function eventoActivo(?string $eventId = null): ?array
    {
        if ($eventId !== null) {
            $response = $this->http()->get('/api/eventos/' . rawurlencode($eventId));
            if ($response->status() === 404) {
                return null;
            }
            $event = $response->throw()->json('evento');
            return ($event['estado'] ?? null) === 'PUBLICADO' ? $event : null;
        }
        return Cache::remember('m2:evento_activo', 60, function () {
            $eventos = $this->http()->get('/api/eventos')->throw()->json() ?? [];
            $id = config('modulo3.m2.evento_id');
            foreach ($eventos as $e) {
                if (!$id || $e['id'] === $id) {
                    return $e;
                }
            }
            return null;
        });
    }

    /**
     * Aparta de 1 a 6 asientos en UN bloqueo de M2 (todo o nada) con el JWT del comprador.
     *
     * @param string[] $asientoIds ids de asiento de M2
     */
    public function lockSeats(array $asientoIds, string $buyerId, ?string $authHeader, ?string $eventId = null): array
    {
        if (!$authHeader || !str_starts_with($authHeader, 'Bearer ')) {
            throw new Exception('Inicia sesión para apartar asientos.', 400);
        }
        $asientoIds = array_values(array_unique($asientoIds));
        if (count($asientoIds) < 1 || count($asientoIds) > self::MAX_SEATS) {
            throw new Exception('Elige de 1 a ' . self::MAX_SEATS . ' asientos.', 400);
        }
        $evento = $this->eventoActivo($eventId);
        if (!$evento) {
            throw new Exception('Por ahora no hay eventos a la venta.', 404);
        }

        // El bloqueo se pide con el JWT del comprador: M2 liga el lock_token a su sub (no a un dato del cliente).
        $res = $this->http()->withHeaders(['Authorization' => $authHeader])
            ->post('/api/asientos/bloquear', ['evento_id' => $evento['id'], 'asiento_ids' => $asientoIds]);
        if ($res->failed()) {
            $code = in_array($res->status(), [404, 409, 429], true) ? $res->status() : 400;
            $detail = $res->json('detail');
            // Mensajes para el comprador; el detalle técnico de M2 queda en el log.
            Log::info('[M3 -> M2] bloqueo rechazado', ['status' => $res->status(), 'detail' => $detail]);
            $mensaje = match ($res->status()) {
                409 => is_string($detail) && str_starts_with($detail, 'Asientos no disponibles')
                    ? str_replace('Asientos no disponibles', 'Alguien más acaba de apartar', $detail) . '. Elige otros asientos.'
                    : (is_string($detail) ? $detail : 'Esos asientos ya no están disponibles. Elige otros.'),
                429 => 'Hiciste muchos intentos seguidos. Espera un minuto y vuelve a intentarlo.',
                401, 403 => 'Tu sesión expiró. Vuelve a iniciar sesión.',
                404 => 'Ese evento o asiento ya no está a la venta.',
                default => 'No pudimos apartar tus asientos. Intenta de nuevo.',
            };
            throw new Exception($mensaje, $code);
        }

        $token = $res->json('lock_token');
        $payload = $this->tokenPayload($token);
        if (($payload['usuario_id'] ?? null) !== $buyerId) {
            throw new Exception('El bloqueo de M2 no corresponde al comprador.', 400);
        }
        $ids = $payload['asiento_ids'] ?? [];
        sort($ids);
        $pedidos = $asientoIds;
        sort($pedidos);
        if (($payload['evento_id'] ?? null) !== $evento['id'] || $ids !== $pedidos) {
            throw new Exception('El bloqueo de M2 no corresponde a los asientos elegidos.', 400);
        }

        $jti = $payload['jti'];
        $ttl = max(60, (int) $res->json('exp') - time()) + 3600; // se conserva tras vencer para marcar VENDIDO
        Cache::put("m2:lock:{$jti}", [
            'lock_token' => $token,
            'evento_id' => $evento['id'],
            // Orden del lock_token (ordenados): define el sufijo :n de cada reservationId en M4.
            'asiento_ids' => $payload['asiento_ids'],
            'asiento_id' => $payload['asiento_ids'][0], // compatibilidad con entradas de un solo asiento
            'buyer_id' => $buyerId,
        ], $ttl);

        Log::channel('crypto_tunnel')->info("\n[BLOQUEO M2] " . count($ids) . " asiento(s) apartados en el Módulo 2 (jti {$jti}).");

        return $this->reservation($jti, $buyerId);
    }

    /** Compatibilidad: un solo asiento. */
    public function lockSeat(string $asientoId, string $buyerId, ?string $authHeader): array
    {
        return $this->lockSeats([$asientoId], $buyerId, $authHeader);
    }

    /** Verifica el lock_token con M2: precio, evento y vigencia salen de la BD de M2, no del navegador. */
    public function reservation(string $reservationId, string $buyerId): array
    {
        $lock = Cache::get("m2:lock:{$reservationId}");
        if (!$lock) {
            throw new Exception('La reserva no existe o ya fue liberada.');
        }
        if ($lock['buyer_id'] !== $buyerId) {
            throw new Exception('Esta reserva pertenece a otro comprador.');
        }

        $v = $this->internal()->post('/internal/lock-tokens/verify', ['lock_token' => $lock['lock_token']])->throw()->json();
        if (!($v['valid'] ?? false)) {
            Log::info('[M3 -> M2] lock_token no válido', ['motivo' => $v['motivo'] ?? null]);
            throw new Exception('Se terminó el tiempo para pagar y tus asientos se liberaron. Elígelos de nuevo.');
        }
        if (($v['payload']['usuario_id'] ?? null) !== $buyerId || ($v['payload']['jti'] ?? null) !== $reservationId) {
            throw new Exception('Esta reserva pertenece a otro comprador.');
        }

        // M2 devuelve los asientos en el orden del lock_token (asiento_ids ordenados): mismo orden que usó para M4.
        $orden = $v['payload']['asiento_ids'];
        $porId = collect($v['asientos'])->keyBy('id');
        if (count($orden) < 1 || $porId->count() !== count($orden)) {
            throw new Exception('Módulo 2 devolvió asientos incompletos para la reserva.');
        }
        $varios = count($orden) > 1;
        $seats = [];
        foreach (array_values($orden) as $i => $id) {
            $a = $porId[$id];
            $n = $i + 1;
            $seats[] = [
                'n' => $n,
                'reservationId' => $varios ? "{$reservationId}:{$n}" : $reservationId,
                'asientoId' => $id,
                'seatId' => "{$a['fila']}-{$a['numero']}",
                'zona' => $a['zona'] ?? null,
                'amountMinor' => (int) $a['precio_centavos'],
            ];
        }
        $total = array_sum(array_column($seats, 'amountMinor'));
        if ($total !== (int) $v['total_centavos']) {
            throw new Exception('El total de M2 no coincide con sus asientos.');
        }

        $evento = $v['evento'];
        $tz = config('modulo3.m2.zona_horaria');
        $inicio = CarbonImmutable::parse("{$evento['fecha']} {$evento['hora_inicio']}", $tz)->utc();
        $fin = CarbonImmutable::parse("{$evento['fecha']} {$evento['hora_fin']}", $tz)->utc();
        $exp = (int) $v['payload']['exp'];

        $reserva = [
            'reservationId' => $reservationId,
            'buyerId' => $buyerId,
            'status' => 'LOCKED',
            'amountMinor' => $total,
            'currency' => self::CURRENCY,
            'eventId' => $evento['id'],
            'seatId' => implode(', ', array_column($seats, 'seatId')),
            'seats' => $seats,
            'eventName' => $evento['nombre'],
            'venue' => config('modulo3.m2.recinto'),
            'eventStartsAt' => $inicio->format('Y-m-d\TH:i:s\Z'),
            'eventEndsAt' => $fin->format('Y-m-d\TH:i:s\Z'),
            'expiresAt' => CarbonImmutable::createFromTimestampUTC($exp)->toIso8601String(),
            'remainingSeconds' => max(0, $exp - time()),
        ];
        // Detalle para M4 al confirmarse el pago (el bloqueo puede vencer mientras el banco responde).
        Cache::put("m2:res:{$reservationId}", $reserva, 7200);

        return $reserva;
    }

    public function ticketingDetails(string $reservationId): ?array
    {
        $r = Cache::get("m2:res:{$reservationId}");
        return $r ? [
            'reservationId' => $reservationId,
            'eventId' => $r['eventId'],
            'seatId' => $r['seatId'],
            'eventName' => $r['eventName'],
            'venue' => $r['venue'],
            'eventStartsAt' => $r['eventStartsAt'],
            'eventEndsAt' => $r['eventEndsAt'],
        ] : null;
    }

    /**
     * Marca VENDIDO un asiento del bloqueo con el ticket_id de M4. Idempotente en M2 con el mismo ticket_id.
     * Sin $asientoId (entradas antiguas de un solo asiento) se usa el primero del bloqueo.
     */
    public function markSold(string $reservationId, string $ticketId, ?string $asientoId = null): bool
    {
        $lock = Cache::get("m2:lock:{$reservationId}");
        if (!$lock) {
            Log::error("[M3 -> M2] Sin lock_token para marcar VENDIDO la reserva {$reservationId}");
            return false;
        }
        $asientoId ??= $lock['asiento_id'];
        if (!in_array($asientoId, $lock['asiento_ids'] ?? [$lock['asiento_id']], true)) {
            Log::error("[M3 -> M2] El asiento {$asientoId} no pertenece a la reserva {$reservationId}");
            return false;
        }
        $res = $this->internal()->post('/internal/asientos/vendido', [
            'evento_id' => $lock['evento_id'],
            'asiento_id' => $asientoId,
            'ticket_id' => $ticketId,
            'lock_token' => $lock['lock_token'],
        ]);
        Log::channel('crypto_tunnel')->info("\n[VENTA CONFIRMADA M2] Reserva {$reservationId} asiento {$asientoId} -> VENDIDO (boleto {$ticketId}) HTTP {$res->status()}");
        if ($res->failed()) {
            Log::error('[M3 -> M2] vendido rechazado', ['status' => $res->status(), 'body' => $res->json()]);
            return false;
        }
        return true;
    }

    /** Libera TODO el bloqueo (todos sus asientos) con su lock_token: pago fallido, expirado o abandono. */
    public function release(string $reservationId, string $motivo, ?string $buyerId = null): void
    {
        $lock = Cache::get("m2:lock:{$reservationId}");
        if (!$lock || ($buyerId !== null && $lock['buyer_id'] !== $buyerId)) {
            return;
        }
        $res = $this->internal()->post('/internal/asientos/liberar', [
            'evento_id' => $lock['evento_id'],
            'asiento_ids' => $lock['asiento_ids'] ?? [$lock['asiento_id']],
            'motivo' => mb_substr($motivo, 0, 200),
            'lock_token' => $lock['lock_token'],
            'usuario_id' => $lock['buyer_id'],
        ]);
        Log::channel('crypto_tunnel')->info("\n[ASIENTOS LIBERADOS M2] Reserva {$reservationId} ({$motivo}) HTTP {$res->status()} " .
            json_encode($res->json('liberados') ?? []));
    }

    private function tokenPayload(string $token): array
    {
        // Solo se LEE el payload (base64url) para obtener jti/usuario_id; la autenticidad la verifica M2.
        $part = explode('.', $token)[0] ?? '';
        $json = base64_decode(strtr($part, '-_', '+/') . str_repeat('=', (4 - strlen($part) % 4) % 4), true);
        $payload = $json ? json_decode($json, true) : null;
        if (!is_array($payload) || empty($payload['jti']) || empty($payload['asiento_ids']) || !is_array($payload['asiento_ids'])) {
            throw new Exception('lock_token de M2 con formato inesperado.');
        }
        return $payload;
    }

    private function http(): PendingRequest
    {
        return Http::baseUrl(rtrim(config('modulo3.services.m2_api_url'), '/'))->acceptJson()->timeout(5);
    }

    private function internal(): PendingRequest
    {
        $key = config('modulo3.m2.internal_key');
        if (!$key) {
            throw new Exception('Falta la llave interna del Módulo 2 (M2_INTERNAL_API_KEY).');
        }
        return $this->http()->withHeaders(['X-Internal-Key' => $key]);
    }
}
