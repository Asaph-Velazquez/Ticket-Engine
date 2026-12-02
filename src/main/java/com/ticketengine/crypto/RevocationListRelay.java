package com.ticketengine.crypto;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.cert.CRL;
import java.security.cert.CRLException;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509CRL;
import java.security.cert.X509Certificate;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Reenvía la CRL del Módulo 1 ({@code GET /pki/crl}) para la Wallet, que solo habla con el gateway
 * ({@code /m4/pki/crl}). La CRL está firmada por la intermedia, así que M4 no puede alterarla sin que
 * la Wallet lo note; aun así solo reenvía las CRL que verifica con una CA de su propia cadena.
 * Caché de 15 s; si M1 no responde se sirve la última copia buena (el cliente revisa nextUpdate).
 * También informa si el certificado de M4 aparece revocado (lo registra en el log).
 */
public final class RevocationListRelay {
    private static final Logger LOG = LoggerFactory.getLogger(RevocationListRelay.class);
    private static final Duration TTL = Duration.ofSeconds(15);
    private static final int MAX_BYTES = 512 * 1024;

    private record Cached(String pem, List<X509CRL> crls, Instant fetchedAt) { }

    private final URI url;
    private final CertificateChainService chain;
    private final Clock clock;
    private final HttpClient client;
    private Cached cached;
    private Instant nextAttempt = Instant.MIN;
    private Boolean lastRevoked;

    public RevocationListRelay(String url, CertificateChainService chain, Clock clock) {
        this.url = url == null || url.isBlank() ? null : URI.create(url.trim());
        this.chain = chain;
        this.clock = clock;
        this.client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3))
                .followRedirects(HttpClient.Redirect.NEVER).build();
    }

    public boolean enabled() {
        return url != null;
    }

    /** CRL(s) en PEM verificadas con la cadena de M4; vacío si no está configurado o nunca se obtuvo. */
    public synchronized Optional<String> pem() {
        refreshIfStale();
        return Optional.ofNullable(cached).map(Cached::pem);
    }

    /** Estado de revocación del certificado de M4 según la última CRL obtenida (sin ir a la red). */
    public synchronized Map<String, Object> revocation() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("crlRelay", enabled());
        X509Certificate leaf = chain.current().certificate();
        if (cached == null || leaf == null) {
            out.put("revoked", null);
            return out;
        }
        out.put("checkedAt", cached.fetchedAt().toString());
        out.put("revoked", revoked(leaf, cached.crls()));
        return out;
    }

    private void refreshIfStale() {
        Instant now = clock.instant();
        if (url == null || now.isBefore(nextAttempt)) {
            return;
        }
        nextAttempt = now.plus(TTL);
        try {
            HttpResponse<InputStream> response = client.send(HttpRequest.newBuilder(url).timeout(Duration.ofSeconds(5))
                    .header("Accept", "application/pkix-crl").GET().build(), HttpResponse.BodyHandlers.ofInputStream());
            byte[] body;
            try (InputStream in = response.body()) {
                body = in.readNBytes(MAX_BYTES + 1);
            }
            if (response.statusCode() != 200 || body.length > MAX_BYTES) {
                throw new IOException("respuesta HTTP " + response.statusCode());
            }
            List<X509CRL> verified = verified(body);
            if (verified.isEmpty()) {
                throw new IOException("ninguna CRL está firmada por una CA de la cadena de M4");
            }
            cached = new Cached(pem(verified), verified, now);
            X509Certificate leaf = chain.current().certificate();
            Boolean isRevoked = leaf == null ? null : revoked(leaf, verified);
            if (Boolean.TRUE.equals(isRevoked) && !Boolean.TRUE.equals(lastRevoked)) {
                LOG.error("PKI del Módulo 1: el certificado de firma de M4 (serie {}) está REVOCADO en la CRL; "
                        + "la Wallet y el validador rechazarán sus boletos", leaf.getSerialNumber().toString(16));
            }
            lastRevoked = isRevoked;
        } catch (IOException | GeneralSecurityException | RuntimeException ex) {
            LOG.warn("PKI del Módulo 1: no se pudo actualizar la CRL ({}); se conserva la última copia", ex.getMessage());
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        }
    }

    private List<X509CRL> verified(byte[] body) throws CertificateException, CRLException {
        List<X509Certificate> authorities = chain.current().chain();
        List<X509CRL> out = new ArrayList<>();
        for (CRL crl : CertificateFactory.getInstance("X.509").generateCRLs(new ByteArrayInputStream(body))) {
            X509CRL x509 = (X509CRL) crl;
            for (X509Certificate ca : authorities) {
                if (ca.getBasicConstraints() >= 0 && ca.getSubjectX500Principal().equals(x509.getIssuerX500Principal())
                        && verifies(x509, ca)) {
                    out.add(x509);
                    break;
                }
            }
        }
        return out;
    }

    private static boolean verifies(X509CRL crl, X509Certificate ca) {
        try {
            crl.verify(ca.getPublicKey());
            return true;
        } catch (GeneralSecurityException | RuntimeException ex) {
            return false;
        }
    }

    private static Boolean revoked(X509Certificate leaf, List<X509CRL> crls) {
        for (X509CRL crl : crls) {
            if (crl.getIssuerX500Principal().equals(leaf.getIssuerX500Principal())) {
                return crl.isRevoked(leaf);
            }
        }
        return null;
    }

    private static String pem(List<X509CRL> crls) throws CRLException {
        Base64.Encoder mime = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII));
        StringBuilder out = new StringBuilder();
        for (X509CRL crl : crls) {
            out.append("-----BEGIN X509 CRL-----\n").append(mime.encodeToString(crl.getEncoded()))
                    .append("\n-----END X509 CRL-----\n");
        }
        return out.toString();
    }
}
