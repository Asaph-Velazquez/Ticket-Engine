<?php

use App\Services\Integrations\M2BookingService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    return redirect()->route('checkout.show');
});

Route::get('/checkout', function (Request $request, M2BookingService $m2) {
    // Asientos simulados (M3_MOCK_M2=true) o del evento a la venta en el Módulo 2 real.
    try {
        $asientos = $m2->listSeats();
    } catch (\Throwable $e) {
        report($e);
        $asientos = [];
    }

    // Preselección opcional (?seat=ID o ?seats=ID1,ID2): solo asientos que existen y están libres.
    $maxSeats = $m2->maxSeatsPerOrder();
    $libres = collect($asientos)->where('status', 'FREE')->pluck('seat_id')->all();
    $pedidos = array_filter(array_merge(
        explode(',', (string) $request->query('seats', '')),
        [(string) $request->query('seat', '')]
    ));
    $selected = array_slice(array_values(array_unique(array_intersect($pedidos, $libres))), 0, $maxSeats);

    return view('checkout', [
        'stripeKey' => config('modulo3.stripe.key'),
        'asientos' => $asientos,
        'selectedSeats' => $selected,
        'maxSeats' => $maxSeats,
        // Mapa en vivo por el WebSocket de M2 (mismo origen, /ws/eventos/{id}); null con M2 simulado.
        'liveEventId' => $m2->liveEventId(),
        'mockM1' => (bool) config('modulo3.mock_m1'),
        'gateway' => config('modulo3.payment_gateway'),
        // Detrás del gateway del sistema, /auth/* llega al Módulo 1 en el mismo origen.
        'authBase' => env('M1_PUBLIC_BASE_URL', ''),
        'walletUrl' => config('modulo3.services.wallet_url'),
    ]);
})->name('checkout.show');
