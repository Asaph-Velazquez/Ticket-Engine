<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

// Más asientos simulados (sustituto de M2) para repetir la demo de integración.
return new class extends Migration {
    public function up(): void
    {
        foreach (range(1, 12) as $n) {
            $seat = sprintf('B-%02d', $n);
            if (!DB::table('m3_mock_asientos')->where('seat_id', $seat)->exists()) {
                DB::table('m3_mock_asientos')->insert([
                    'event_id' => 'evt_2026_001',
                    'seat_id' => $seat,
                    'status' => 'FREE',
                    'amount_minor' => 125000,
                    'currency' => 'MXN',
                    'created_at' => now(),
                    'updated_at' => now(),
                ]);
            }
        }
    }

    public function down(): void
    {
        DB::table('m3_mock_asientos')->where('seat_id', 'like', 'B-%')->delete();
    }
};
