package com.ticketengine.crypto;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.Certificate;
import java.security.cert.CertificateException;
import java.security.cert.CertificateExpiredException;
import java.security.cert.CertificateFactory;
import java.security.cert.CertificateNotYetValidException;
import java.security.cert.X509Certificate;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Collections;
import java.util.Date;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * Certificado X.509 que el Módulo 1 emitió para la llave de firma de M4 (perfil {@code event-signing})
 * y su cadena hasta la raíz de la TTP. Lo escribe el enrolamiento ({@code integracion/scripts/m4-pki-enroll.py})
 * en un volumen aparte; esta clase solo lo lee, nunca toca la llave privada.
 *
 * <p>Al arrancar y cada vez que cambian los archivos (se revisa como máximo cada 10 s) comprueba que el
 * certificado sea de la llave con la que M4 firma, que no sea de CA, que tenga KeyUsage digitalSignature
 * y el EKU de firma de eventos, y que lo haya firmado una CA de la cadena. Si algo falla el certificado
 * se rechaza y no se publica. Sin certificado, M4 sigue firmando como antes y lo informa.
 * Quien consume la cadena (M5, M6) valida la raíz fijada, las vigencias y la CRL.
 */
public final class CertificateChainService {
    /** OID del Módulo 1 para firma de boletos/eventos ({@code EVENT_SIGNING_EKU} de {@code app/crypto/ca.py}). */
    public static final String EVENT_SIGNING_EKU = "1.3.6.1.4.1.55555.1.1";
    private static final Logger LOG = LoggerFactory.getLogger(CertificateChainService.class);
    private static final Duration RECHECK = Duration.ofSeconds(10);
    private static final long MAX_FILE_BYTES = 64 * 1024;

    public enum Status { ENROLLED, NOT_ENROLLED, REJECTED }

    /** Estado inmutable: {@code chain} empieza por el certificado de M4 y sigue hacia la raíz. */
    public record Snapshot(Status status, String message, List<X509Certificate> chain) {
        public Snapshot {
            chain = List.copyOf(chain);
        }

        public X509Certificate certificate() {
            return chain.isEmpty() ? null : chain.get(0);
        }
    }

    private final TicketCryptoService crypto;
    private final Path certificateFile;
    private final Path chainFile;
    private final Clock clock;
    private Snapshot snapshot;
    private String fileStamp;
    private Instant nextCheck;

    public CertificateChainService(TicketCryptoService crypto, Path certificateFile, Path chainFile, Clock clock) {
        this.crypto = Objects.requireNonNull(crypto);
        this.certificateFile = Objects.requireNonNull(certificateFile);
        this.chainFile = Objects.requireNonNull(chainFile);
        this.clock = Objects.requireNonNull(clock);
        this.fileStamp = stamp();
        this.snapshot = load();
        this.nextCheck = clock.instant().plus(RECHECK);
        report(null, snapshot);
    }

    /** Estado vigente; vuelve a leer los archivos si cambiaron (el enrolamiento puede ocurrir con M4 en marcha). */
    public synchronized Snapshot current() {
        Instant now = clock.instant();
        if (now.isBefore(nextCheck)) {
            return snapshot;
        }
        nextCheck = now.plus(RECHECK);
        String stamp = stamp();
        if (!stamp.equals(fileStamp)) {
            fileStamp = stamp;
            Snapshot previous = snapshot;
            snapshot = load();
            report(previous, snapshot);
        }
        return snapshot;
    }

    /** JWK pública de M4; con certificado agrega {@code x5c} (RFC 7517 §4.7) y {@code x5t#S256}. */
    public Map<String, Object> jwk() {
        Map<String, Object> jwk = new LinkedHashMap<>(crypto.publicJwk());
        Snapshot current = current();
        if (current.status() == Status.ENROLLED) {
            jwk.put("x5c", x5c(current.chain()));
            jwk.put("x5t#S256", Base64.getUrlEncoder().withoutPadding().encodeToString(sha256(der(current.certificate()))));
        }
        return Collections.unmodifiableMap(jwk);
    }

    /** Descripción pública del certificado y la cadena (nunca contiene material privado). */
    public Map<String, Object> describe() {
        Snapshot current = current();
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("status", current.status().name());
        out.put("message", current.message());
        out.put("kid", crypto.keyId());
        X509Certificate leaf = current.certificate();
        if (current.status() == Status.ENROLLED && leaf != null) {
            Instant now = clock.instant();
            out.put("subject", leaf.getSubjectX500Principal().getName());
            out.put("issuer", leaf.getIssuerX500Principal().getName());
            out.put("serialNumber", leaf.getSerialNumber().toString(16));
            out.put("notBefore", leaf.getNotBefore().toInstant().toString());
            out.put("notAfter", leaf.getNotAfter().toInstant().toString());
            out.put("currentlyValid", !now.isBefore(leaf.getNotBefore().toInstant()) && !now.isAfter(leaf.getNotAfter().toInstant()));
            out.put("extendedKeyUsage", EVENT_SIGNING_EKU);
            out.put("fingerprintSha256", HexFormat.of().formatHex(sha256(der(leaf))));
            out.put("rootFingerprintSha256", HexFormat.of().formatHex(sha256(der(current.chain().get(current.chain().size() - 1)))));
            out.put("certificatePem", pem(List.of(leaf)));
            out.put("chainPem", pem(current.chain()));
            out.put("x5c", x5c(current.chain()));
        }
        return out;
    }

    /** Certificado de M4 + intermedia(s) + raíz en PEM, o {@code null} si M4 no tiene certificado aceptado. */
    public String chainPem() {
        Snapshot current = current();
        return current.status() == Status.ENROLLED ? pem(current.chain()) : null;
    }

    private Snapshot load() {
        if (!Files.exists(certificateFile)) {
            return new Snapshot(Status.NOT_ENROLLED, "M4 no tiene certificado del Módulo 1: firma con su llave propia sin "
                    + "cadena de confianza (ejecutar el enrolamiento m4-pki-enroll)", List.of());
        }
        try {
            CertificateFactory factory = CertificateFactory.getInstance("X.509");
            List<X509Certificate> leaves = read(factory, certificateFile);
            if (leaves.size() != 1) {
                return rejected("El archivo del certificado de M4 debe contener exactamente un certificado");
            }
            X509Certificate leaf = leaves.get(0);
            List<X509Certificate> authorities = Files.exists(chainFile) ? read(factory, chainFile) : List.of();
            if (!crypto.matchesPublicKey(leaf.getPublicKey())) {
                return rejected("El certificado no corresponde a la llave de firma de M4");
            }
            if (leaf.getBasicConstraints() != -1) {
                return rejected("El certificado de M4 no puede ser de una CA");
            }
            boolean[] keyUsage = leaf.getKeyUsage();
            if (keyUsage == null || !keyUsage[0]) {
                return rejected("El certificado de M4 no permite firma digital (KeyUsage)");
            }
            List<String> eku = leaf.getExtendedKeyUsage();
            if (eku == null || !eku.contains(EVENT_SIGNING_EKU)) {
                return rejected("El certificado de M4 no es de firma de eventos (EKU)");
            }
            List<X509Certificate> chain = order(leaf, authorities);
            if (chain.size() < 2) {
                return rejected("Ninguna CA de la cadena del Módulo 1 firmó el certificado de M4");
            }
            String validity = "Certificado del Módulo 1 vigente";
            try {
                leaf.checkValidity(Date.from(clock.instant()));
            } catch (CertificateExpiredException ex) {
                validity = "El certificado del Módulo 1 venció: hay que renovarlo con m4-pki-enroll";
            } catch (CertificateNotYetValidException ex) {
                validity = "El certificado del Módulo 1 aún no es válido";
            }
            return new Snapshot(Status.ENROLLED, validity, chain);
        } catch (CertificateException | IOException ex) {
            return rejected("No se pudo leer el certificado o la cadena del Módulo 1");
        }
    }

    /** Ordena la cadena: hoja, su emisor y así hasta la raíz autofirmada (o hasta donde lleguen las CA). */
    private static List<X509Certificate> order(X509Certificate leaf, List<X509Certificate> authorities) {
        List<X509Certificate> chain = new ArrayList<>(List.of(leaf));
        X509Certificate current = leaf;
        while (chain.size() <= authorities.size() + 1) {
            X509Certificate issuer = null;
            for (X509Certificate candidate : authorities) {
                if (!chain.contains(candidate) && candidate.getBasicConstraints() >= 0
                        && candidate.getSubjectX500Principal().equals(current.getIssuerX500Principal())
                        && signedBy(current, candidate)) {
                    issuer = candidate;
                    break;
                }
            }
            if (issuer == null) {
                break;
            }
            chain.add(issuer);
            if (issuer.getSubjectX500Principal().equals(issuer.getIssuerX500Principal())) {
                break;
            }
            current = issuer;
        }
        return chain;
    }

    private static boolean signedBy(X509Certificate child, X509Certificate issuer) {
        try {
            child.verify(issuer.getPublicKey());
            return true;
        } catch (GeneralSecurityException | RuntimeException ex) {
            return false;
        }
    }

    private static List<X509Certificate> read(CertificateFactory factory, Path file) throws IOException, CertificateException {
        if (Files.size(file) > MAX_FILE_BYTES) {
            throw new IOException("archivo demasiado grande");
        }
        try (InputStream in = Files.newInputStream(file)) {
            Collection<? extends Certificate> certificates = factory.generateCertificates(in);
            List<X509Certificate> out = new ArrayList<>();
            for (Certificate certificate : certificates) {
                out.add((X509Certificate) certificate);
            }
            return out;
        }
    }

    private String stamp() {
        return stampOf(certificateFile) + "|" + stampOf(chainFile);
    }

    private static String stampOf(Path file) {
        try {
            return Files.exists(file) ? Files.getLastModifiedTime(file).toMillis() + ":" + Files.size(file) : "-";
        } catch (IOException ex) {
            return "?";
        }
    }

    private static Snapshot rejected(String message) {
        return new Snapshot(Status.REJECTED, message, List.of());
    }

    private static void report(Snapshot previous, Snapshot next) {
        if (previous != null && previous.status() == next.status() && previous.message().equals(next.message())
                && Objects.equals(previous.certificate(), next.certificate())) {
            return;
        }
        switch (next.status()) {
            case ENROLLED -> LOG.info("PKI del Módulo 1: llave de firma certificada (serie {}, vence {}). {}",
                    next.certificate().getSerialNumber().toString(16), next.certificate().getNotAfter().toInstant(), next.message());
            case NOT_ENROLLED -> LOG.warn("PKI del Módulo 1: {}", next.message());
            case REJECTED -> LOG.error("PKI del Módulo 1: certificado rechazado y no publicado: {}", next.message());
        }
    }

    static byte[] der(X509Certificate certificate) {
        try {
            return certificate.getEncoded();
        } catch (CertificateException ex) {
            throw new IllegalStateException("Certificado no codificable", ex);
        }
    }

    private static List<String> x5c(List<X509Certificate> chain) {
        return chain.stream().map(c -> Base64.getEncoder().encodeToString(der(c))).toList();
    }

    static String pem(List<X509Certificate> chain) {
        Base64.Encoder mime = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII));
        StringBuilder out = new StringBuilder();
        for (X509Certificate certificate : chain) {
            out.append("-----BEGIN CERTIFICATE-----\n").append(mime.encodeToString(der(certificate)))
                    .append("\n-----END CERTIFICATE-----\n");
        }
        return out.toString();
    }

    private static byte[] sha256(byte[] bytes) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(bytes);
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException("SHA-256 no disponible", ex);
        }
    }
}
