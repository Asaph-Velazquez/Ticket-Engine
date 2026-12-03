<?php

use App\Services\Integrations\M2BookingService;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    return redirect()->route('checkout.show');
});

Route::get('/checkout', function (Request $request, M2BookingService $m2) {
    $eventId = $request->query('event');
    if (!config('modulo3.mock_m2') && $eventId === null) {
        return redirect('/');
    }
    if ($eventId !== null && (!is_string($eventId) || !\Illuminate\Support\Str::isUuid($eventId))) {
        abort(404, 'El evento no está disponible. Vuelve a la cartelera para elegir otro.');
    }
    $liveEventId = $m2->liveEventId($eventId);
    if (!config('modulo3.mock_m2') && $liveEventId === null) {
        abort(404, 'El evento no está disponible. Vuelve a la cartelera para elegir otro.');
    }
    // Asientos simulados (M3_MOCK_M2=true) o del evento a la venta en el Módulo 2 real.
    try {
        $asientos = $m2->listSeats($eventId);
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
        'liveEventId' => $liveEventId,
        'event' => $m2->eventSummary($eventId),
        'mockM1' => (bool) config('modulo3.mock_m1'),
        'gateway' => config('modulo3.payment_gateway'),
        // Detrás del gateway del sistema, /auth/* llega al Módulo 1 en el mismo origen.
        'authBase' => env('M1_PUBLIC_BASE_URL', ''),
        'walletUrl' => config('modulo3.services.wallet_url'),
    ]);
})->name('checkout.show');
