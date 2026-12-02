<?php

namespace App\Services\Integrations;

use Exception;
use Firebase\JWT\JWK;
use Firebase\JWT\JWT;
use Illuminate\Support\Facades\Cache;
use Illuminate\Support\Facades\Http;

class M1AuthService
{
    public function validateBuyerToken(?string $authHeader): array
    {
        if (config('modulo3.mock_m1')) {
            return [
                'sub' => 'usr_102938',
                'sessionId' => 'ses_445566',
                'role' => 'buyer',
                'exp' => now()->addHour()->timestamp,
            ];
        }

        if (!$authHeader || !str_starts_with($authHeader, 'Bearer ')) {
            throw new Exception('Inicia sesión con tu cuenta del Módulo 1 para continuar.');
        }

        $jwt = trim(substr($authHeader, 7));

        $jwks = Cache::remember('m1_jwks_keys', 300, function () {
            $response = Http::timeout(5)->get(config('modulo3.services.m1_jwks_url'));
            if ($response->failed()) {
                throw new Exception('No se pudieron obtener las llaves públicas (JWKS) de M1.');
            }
            return $response->json();
        });

        // M1 firma solo con ES256; el algoritmo por defecto de cada JWK evita aceptar otro.
        JWT::$leeway = 60;
        try {
            $decoded = (array) JWT::decode($jwt, JWK::parseKeySet($jwks, 'ES256'));
        } catch (\Throwable $e) {
            // Si M1 rotó su llave, se vuelve a descargar el JWKS una vez.
            Cache::forget('m1_jwks_keys');
            throw new Exception('Token del Módulo 1 inválido o expirado. Vuelve a iniciar sesión.');
        }

        $aud = $decoded['aud'] ?? null;
        $audOk = is_array($aud) ? in_array(config('modulo3.jwt.audience'), $aud, true) : $aud === config('modulo3.jwt.audience');
        if (($decoded['iss'] ?? null) !== config('modulo3.jwt.issuer') || !$audOk) {
            throw new Exception('El token no fue emitido para la boletera (iss/aud).');
        }

        // M1 usa roles en minúsculas: buyer | admin | staff.
        if (strtolower((string) ($decoded['role'] ?? '')) !== 'buyer') {
            throw new Exception('El usuario no tiene rol buyer autorizado.');
        }

        return $decoded;
    }
}
