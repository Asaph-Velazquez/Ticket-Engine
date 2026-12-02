<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/**
 * Órdenes con varios asientos (un bloqueo de M2 con 1 a 6 asientos).
 *
 * `asientos` guarda, en el orden del lock_token de M2, un elemento por asiento:
 *   {n, reservationId ("<jti>" o "<jti>:<n>"), asientoId, seatId ("FILA-NUMERO"), zona, amountMinor}
 * Las órdenes anteriores (NULL) son de un solo asiento: reservation_id / seat_id / amount_minor.
 */
return new class extends Migration {
    public function up(): void
    {
        Schema::table('m3_orden_pago', function (Blueprint $table) {
            $table->json('asientos')->nullable();
            $table->unsignedTinyInteger('seat_count')->default(1);
        });
    }

    public function down(): void
    {
        Schema::table('m3_orden_pago', function (Blueprint $table) {
            $table->dropColumn(['asientos', 'seat_count']);
        });
    }
};
