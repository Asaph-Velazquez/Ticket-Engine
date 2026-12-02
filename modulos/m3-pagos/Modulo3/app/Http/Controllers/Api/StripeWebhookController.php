<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\EventoWebhook;
use App\Services\Payments\PaymentOutcomeService;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Stripe\Exception\SignatureVerificationException;
use Stripe\Webhook;
use UnexpectedValueException;

class StripeWebhookController extends Controller
{
    public function __construct(
        private readonly PaymentOutcomeService $outcomes
    ) {}

    public function handle(Request $request): JsonResponse
    {
        $payload = $request->getContent();
        $sigHeader = $request->header('Stripe-Signature');
        $webhookSecret = config('modulo3.stripe.webhook_secret');

        try {
            $event = Webhook::constructEvent($payload, (string) $sigHeader, (string) $webhookSecret);
        } catch (UnexpectedValueException $e) {
            return response()->json(['error' => 'Payload inválido'], 400);
        } catch (SignatureVerificationException $e) {
            return response()->json(['error' => 'Firma HMAC-SHA256 inválida'], 400);
        }

        $existingEvent = EventoWebhook::where('stripe_event_id', $event->id)->first();
        if ($existingEvent && $existingEvent->processed) {
            return response()->json(['status' => 'already_processed'], 200);
        }

        $paymentIntent = $event->data->object;
        $paymentIntentId = $paymentIntent->id ?? null;

        $webhookRecord = $existingEvent ?? EventoWebhook::create([
            'stripe_event_id' => $event->id,
            'event_type' => $event->type,
            'stripe_payment_intent_id' => $paymentIntentId,
            'payload' => json_decode($payload, true),
            'processed' => false,
        ]);

        if ($event->type === 'payment_intent.succeeded') {
            $this->outcomes->succeeded($paymentIntentId, $webhookRecord);
        } elseif (in_array($event->type, ['payment_intent.payment_failed', 'payment_intent.canceled'], true)) {
            $status = $event->type === 'payment_intent.canceled' ? 'EXPIRED' : 'FAILED';
            $this->outcomes->failed($paymentIntentId, $status, $event->type, $webhookRecord);
        } else {
            $webhookRecord->update([
                'processed' => true,
                'processed_at' => now(),
            ]);
        }

        return response()->json(['status' => 'received'], 200);
    }
}
