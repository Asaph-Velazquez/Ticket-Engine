package com.ticketengine.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Clock;
import java.util.Optional;
import java.util.regex.Pattern;

@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 1)
public class AdminAuthenticationFilter extends OncePerRequestFilter {
    /** Única forma aceptada de la ruta de la Wallet; cualquier variante cae en el control administrativo. */
    private static final Pattern WALLET_PATH = Pattern.compile("/api/wallet/[A-Za-z0-9][A-Za-z0-9._:-]{0,63}/tickets");

    /** Wallet del titular: Bearer = access token JWT del Módulo 1 (sub = buyerId). */
    public static final String WALLET_ME_PATH = "/api/wallet/me/tickets";
    /** Padrón para el validador de puertas (Módulo 6): Bearer = ticket.validator-token. */
    public static final String VALIDATOR_PATH = "/api/validator/tickets";
    /** Ingreso en puerta reportado por el Módulo 6 (POST, ticket.validator-token); solo UUID canónico. */
    private static final Pattern VALIDATOR_ENTRY_PATH = Pattern.compile(
            "/api/validator/tickets/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/entries");
    /** Atributo de la petición con el sub ya verificado del JWT de M1. */
    public static final String BUYER_ATTRIBUTE = "ticketengine.m1.buyerId";

    private final byte[] expectedDigest;
    private final byte[] walletDigest;
    private final byte[] validatorDigest;
    private final M1JwtVerifier m1;

    public AdminAuthenticationFilter(@Value("${ticket.admin-token}") String adminToken,
                                     @Value("${ticket.wallet-token}") String walletToken,
                                     @Value("${ticket.validator-token}") String validatorToken,
                                     @Value("${ticket.m1.jwks-url:}") String m1JwksUrl,
                                     @Value("${ticket.m1.issuer:https://auth.boletera.local}") String m1Issuer,
                                     @Value("${ticket.m1.audience:boletera-api}") String m1Audience,
                                     Clock clock) {
        requireStrong(adminToken, "administrativo");
        requireStrong(walletToken, "de la Wallet");
        requireStrong(validatorToken, "del validador");
        expectedDigest = digest(adminToken);
        walletDigest = digest(walletToken);
        validatorDigest = digest(validatorToken);
        if (MessageDigest.isEqual(expectedDigest, walletDigest) || MessageDigest.isEqual(expectedDigest, validatorDigest)
                || MessageDigest.isEqual(walletDigest, validatorDigest)) {
            throw new IllegalStateException("Los tokens administrativo, de la Wallet y del validador deben ser distintos");
        }
        m1 = m1JwksUrl == null || m1JwksUrl.isBlank() ? null
                : new M1JwtVerifier(M1JwtVerifier.httpJwks(m1JwksUrl), m1Issuer, m1Audience, clock);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String path = request.getRequestURI().substring(request.getContextPath().length());
        boolean get = "GET".equals(request.getMethod());
        boolean publicRead = get
                && ("/public-key".equals(path) || "/.well-known/jwks.json".equals(path)
                || "/actuator/health".equals(path) || "/openapi.yaml".equals(path)
                // Punto 4: certificado, cadena y CRL de la PKI del Módulo 1 (material público).
                || "/pki/chain".equals(path) || "/pki/chain.pem".equals(path) || "/pki/crl".equals(path));
        // Los webhooks de M2 y M3 se autentican con HMAC en el controlador.
        boolean publicPost = "POST".equals(request.getMethod())
                && ("/verify".equals(path) || "/api/tickets".equals(path) || "/webhooks/payments/confirmed".equals(path)
                || "/webhooks/reservations/confirmed".equals(path));
        // Default-deny also protects matrix parameters and alternate path spellings before MVC normalization.
        if (publicRead || publicPost) {
            chain.doFilter(request, response);
            return;
        }
        String header = request.getHeader("Authorization");
        if (get && WALLET_ME_PATH.equals(path)) {
            Optional<String> buyer = m1 == null || header == null || !header.startsWith("Bearer ")
                    ? Optional.empty() : m1.subject(header.substring(7));
            if (buyer.isEmpty()) {
                response.setStatus(m1 == null ? 503 : 401);
                response.setHeader("WWW-Authenticate", "Bearer realm=\"m1-auth\"");
                response.setContentType("application/json");
                response.getWriter().write(m1 == null
                        ? "{\"code\":\"M1_DISABLED\",\"message\":\"Integración con el Módulo 1 no configurada\"}"
                        : "{\"code\":\"UNAUTHORIZED\",\"message\":\"Se requiere un access token válido del Módulo 1\"}");
                return;
            }
            request.setAttribute(BUYER_ATTRIBUTE, buyer.get());
            chain.doFilter(request, response);
            return;
        }
        boolean validatorRoute = get && VALIDATOR_PATH.equals(path)
                || "POST".equals(request.getMethod()) && VALIDATOR_ENTRY_PATH.matcher(path).matches();
        boolean walletRoute = get && !validatorRoute && WALLET_PATH.matcher(path).matches();
        byte[] required = validatorRoute ? validatorDigest : walletRoute ? walletDigest : expectedDigest;
        if (header == null || !header.startsWith("Bearer ")
                || !MessageDigest.isEqual(required, digest(header.substring(7)))) {
            response.setStatus(401);
            response.setHeader("WWW-Authenticate", validatorRoute ? "Bearer realm=\"ticket-engine-validator\""
                    : walletRoute ? "Bearer realm=\"ticket-engine-wallet\"" : "Bearer realm=\"ticket-engine-admin\"");
            response.setContentType("application/json");
            response.getWriter().write(walletRoute
                    ? "{\"code\":\"UNAUTHORIZED\",\"message\":\"Credencial de la Wallet requerida\"}"
                    : "{\"code\":\"UNAUTHORIZED\",\"message\":\"Acceso administrativo requerido\"}");
            return;
        }
        chain.doFilter(request, response);
    }

    private static void requireStrong(String token, String label) {
        if (token.getBytes(StandardCharsets.UTF_8).length < 32 || token.isBlank()) {
            throw new IllegalStateException("Se requiere un token " + label + " de al menos 32 bytes");
        }
    }

    private static byte[] digest(String text) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 no disponible", ex);
        }
    }
}
