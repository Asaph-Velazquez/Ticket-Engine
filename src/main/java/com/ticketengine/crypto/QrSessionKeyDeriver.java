package com.ticketengine.crypto;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Base64;

/**
 * Deriva la {@code SK_session} del QR dinámico (Módulos 5 y 6) a partir de un secreto maestro.
 *
 * <pre>
 * SK_session = base64url( HMAC-SHA256( UTF8(secretoMaestro), UTF8("m5-qr-session-v1|" + ticketId) ) )
 * </pre>
 *
 * <p>La derivación es determinista: no se guarda nada nuevo en la tabla inmutable de boletos
 * y la misma clave llega a la Wallet del titular (ruta con JWT de M1) y al validador de puertas
 * (ruta con su token de servicio). El secreto maestro nunca sale de este servicio.</p>
 */
public final class QrSessionKeyDeriver {
    private static final String CONTEXT = "m5-qr-session-v1|";
    private final byte[] master;

    public QrSessionKeyDeriver(String masterSecret) {
        if (masterSecret == null || masterSecret.getBytes(StandardCharsets.UTF_8).length < 32) {
            throw new IllegalStateException("Se requiere un secreto del QR dinámico de al menos 32 bytes");
        }
        this.master = masterSecret.getBytes(StandardCharsets.UTF_8);
    }

    public String derive(String ticketId) {
        if (ticketId == null || ticketId.isEmpty() || ticketId.contains(".")) {
            throw new IllegalArgumentException("ticketId inválido para el QR dinámico");
        }
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(master, "HmacSHA256"));
            byte[] key = mac.doFinal((CONTEXT + ticketId).getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(key);
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException("HMAC-SHA256 no disponible", ex);
        }
    }
}
