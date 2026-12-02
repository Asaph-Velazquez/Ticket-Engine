<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\HasMany;

class OrdenPago extends Model
{
    protected $table = 'm3_orden_pago';
    public $incrementing = false;
    protected $keyType = 'string';

    protected $fillable = [
        'id',
        'reservation_id',
        'buyer_id',
        'event_id',
        'seat_id',
        'asientos',
        'seat_count',
        'amount_minor',
        'currency',
        'status',
        'buyer_email',
        'expires_at',
        'paid_at',
    ];

    protected $casts = [
        'amount_minor' => 'integer',
        'seat_count' => 'integer',
        'asientos' => 'array',
        'expires_at' => 'datetime',
        'paid_at' => 'datetime',
    ];

    /**
     * Un elemento por asiento de la orden, cada uno con su reservationId para M4.
     * Las órdenes de antes de la migración 000009 son de un solo asiento.
     *
     * @return array<int, array{n:int, reservationId:string, asientoId:?string, seatId:string, amountMinor:int}>
     */
    public function seatItems(): array
    {
        if (is_array($this->asientos) && count($this->asientos) > 0) {
            return array_values($this->asientos);
        }

        return [[
            'n' => 1,
            'reservationId' => $this->reservation_id,
            'asientoId' => null,
            'seatId' => $this->seat_id,
            'amountMinor' => (int) $this->amount_minor,
        ]];
    }

    /**
     * paymentId que M3 envía a M4 para el asiento n: el id del pago si la orden tiene un asiento;
     * "<pago>:<n>" si tiene varios (M4 emite un boleto por paymentId).
     */
    public static function seatPaymentId(string $paymentId, int $n, int $total): string
    {
        return $total > 1 ? "{$paymentId}:{$n}" : $paymentId;
    }

    public function transacciones(): HasMany
    {
        return $this->hasMany(TransaccionPago::class, 'orden_pago_id', 'id');
    }
}
