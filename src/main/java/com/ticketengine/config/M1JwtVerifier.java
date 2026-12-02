package com.ticketengine.config;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.math.BigInteger;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * Verifica los access tokens del Módulo 1 (JWT ES256 publicado en su JWKS).
 *
 * <p>Se usa únicamente para que la Wallet (M5) consulte <em>sus propios</em> boletos:
 * el {@code sub} del token es el {@code buyerId} con el que M3 confirmó el pago.
 * Reglas (las mismas del middleware de M1): solo {@code alg=ES256}, {@code kid}
 * presente en el JWKS, {@code iss} y {@code aud} exactos, {@code exp}/{@code nbf}
 * con 60 s de tolerancia. Nunca se acepta una llave incluida en el propio token.</p>
 */
public final class M1JwtVerifier {
    private static final Pattern PART = Pattern.compile("[A-Za-z0-9_-]+");
    private static final Pattern SUBJECT = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._:-]{0,63}");
    private static final TypeReference<Map<String, Object>> MAP = new TypeReference<>() { };
    private static final Duration LEEWAY = Duration.ofSeconds(60);
    private static final Duration CACHE_TTL = Duration.ofMinutes(10);
    private static final int MAX_TOKEN_LENGTH = 8_192;

    private final Supplier<String> jwksSource;
    private final String issuer;
    private final String audience;
    private final Clock clock;
    private final ObjectMapper json = new ObjectMapper();

    private volatile Map<String, ECPublicKey> keys = Map.of();
    private volatile Instant fetchedAt = Instant.EPOCH;

    public M1JwtVerifier(Supplier<String> jwksSource, String issuer, String audience, Clock clock) {
        if (issuer == null || issuer.isBlank() || audience == null || audience.isBlank()) {
            throw new IllegalArgumentException("Se requieren issuer y audience del Módulo 1");
        }
        this.jwksSource = jwksSource;
        this.issuer = issuer;
        this.audience = audience;
        this.clock = clock;
    }

    /** Fuente HTTP del JWKS de M1 con timeouts cortos. */
    public static Supplier<String> httpJwks(String url) {
        HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
        URI uri = URI.create(url);
        return () -> {
            try {
                HttpResponse<String> response = client.send(
                        HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(5)).GET().build(),
                        HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                if (response.statusCode() != 200 || response.body().length() > 65_536) {
                    throw new IllegalStateException("JWKS de M1 no disponible");
                }
                return response.body();
            } catch (IOException ex) {
                throw new IllegalStateException("JWKS de M1 no disponible", ex);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("JWKS de M1 no disponible", ex);
            }
        };
    }

    /** Devuelve el {@code sub} si el token es válido; vacío en cualquier otro caso. */
    public Optional<String> subject(String token) {
        try {
            if (token == null || token.isEmpty() || token.length() > MAX_TOKEN_LENGTH) {
                return Optional.empty();
            }
            String[] parts = token.split("\\.", -1);
            if (parts.length != 3 || !PART.matcher(parts[0]).matches() || !PART.matcher(parts[1]).matches()
                    || !PART.matcher(parts[2]).matches()) {
                return Optional.empty();
            }
            Map<String, Object> header = json.readValue(decode(parts[0]), MAP);
            if (!"ES256".equals(header.get("alg")) || !(header.get("kid") instanceof String kid)
                    || header.containsKey("jwk") || header.containsKey("jku") || header.containsKey("x5u")) {
                return Optional.empty();
            }
            ECPublicKey key = keyFor(kid);
            if (key == null) {
                return Optional.empty();
            }
            byte[] signature = decode(parts[2]);
            if (signature.length != 64) {
                return Optional.empty();
            }
            Signature verifier = Signature.getInstance("SHA256withECDSAinP1363Format");
            verifier.initVerify(key);
            verifier.update((parts[0] + "." + parts[1]).getBytes(StandardCharsets.US_ASCII));
            if (!verifier.verify(signature)) {
                return Optional.empty();
            }
            Map<String, Object> claims = json.readValue(decode(parts[1]), MAP);
            return validClaims(claims) ? Optional.of((String) claims.get("sub")) : Optional.empty();
        } catch (IOException | GeneralSecurityException | RuntimeException ex) {
            return Optional.empty();
        }
    }

    private boolean validClaims(Map<String, Object> claims) {
        Instant now = clock.instant();
        if (!issuer.equals(claims.get("iss")) || !audienceMatches(claims.get("aud"))) {
            return false;
        }
        if (!(claims.get("sub") instanceof String sub) || !SUBJECT.matcher(sub).matches()) {
            return false;
        }
        Long exp = epoch(claims.get("exp"));
        if (exp == null || !Instant.ofEpochSecond(exp).plus(LEEWAY).isAfter(now)) {
            return false;
        }
        Long nbf = epoch(claims.get("nbf"));
        return nbf == null || !Instant.ofEpochSecond(nbf).minus(LEEWAY).isAfter(now);
    }

    private boolean audienceMatches(Object aud) {
        if (aud instanceof String single) {
            return audience.equals(single);
        }
        return aud instanceof List<?> many && many.contains(audience);
    }

    private static Long epoch(Object value) {
        return value instanceof Number number && number.doubleValue() == number.longValue() ? number.longValue() : null;
    }

    private ECPublicKey keyFor(String kid) {
        ECPublicKey key = keys.get(kid);
        boolean stale = Duration.between(fetchedAt, clock.instant()).compareTo(CACHE_TTL) > 0;
        if (key == null || stale) {
            // Un kid desconocido refresca el JWKS (rotación en M1); como mucho una vez cada 30 s.
            if (key == null && !stale && Duration.between(fetchedAt, clock.instant()).getSeconds() < 30) {
                return null;
            }
            refresh();
            key = keys.get(kid);
        }
        return key;
    }

    private synchronized void refresh() {
        try {
            Map<String, Object> jwks = json.readValue(jwksSource.get(), MAP);
            Map<String, ECPublicKey> loaded = new HashMap<>();
            if (jwks.get("keys") instanceof List<?> list) {
                for (Object item : list) {
                    if (item instanceof Map<?, ?> jwk && "EC".equals(jwk.get("kty")) && "P-256".equals(jwk.get("crv"))
                            && jwk.get("kid") instanceof String kid && jwk.get("x") instanceof String x
                            && jwk.get("y") instanceof String y) {
                        loaded.put(kid, publicKey(x, y));
                    }
                }
            }
            keys = Map.copyOf(loaded);
        } catch (IOException | GeneralSecurityException | RuntimeException ex) {
            // Se conservan las llaves anteriores; el token se rechaza si su kid no está.
        } finally {
            fetchedAt = clock.instant();
        }
    }

    static ECPublicKey publicKey(String x, String y) throws GeneralSecurityException {
        byte[] xb = decode(x);
        byte[] yb = decode(y);
        if (xb.length != 32 || yb.length != 32) {
            throw new GeneralSecurityException("Coordenadas P-256 inválidas");
        }
        AlgorithmParameters parameters = AlgorithmParameters.getInstance("EC");
        parameters.init(new ECGenParameterSpec("secp256r1"));
        ECParameterSpec spec = parameters.getParameterSpec(ECParameterSpec.class);
        BigInteger px = new BigInteger(1, xb);
        BigInteger py = new BigInteger(1, yb);
        BigInteger p = ((java.security.spec.ECFieldFp) spec.getCurve().getField()).getP();
        if (px.compareTo(p) >= 0 || py.compareTo(p) >= 0 || !py.multiply(py).mod(p).equals(
                px.pow(3).add(spec.getCurve().getA().multiply(px)).add(spec.getCurve().getB()).mod(p))) {
            throw new GeneralSecurityException("Punto fuera de la curva P-256");
        }
        return (ECPublicKey) KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(px, py), spec));
    }

    private static byte[] decode(String part) {
        return Base64.getUrlDecoder().decode(part);
    }
}
