package com.ticketengine.api;

import com.ticketengine.crypto.CertificateChainService;
import com.ticketengine.crypto.RevocationListRelay;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Cadena de confianza de la llave de firma de M4 (PKI del Módulo 1). Rutas públicas de solo lectura:
 * <ul>
 *   <li>{@code GET /pki/chain}: JSON con estado, certificado, cadena PEM, x5c, huellas y revocación conocida.</li>
 *   <li>{@code GET /pki/chain.pem}: certificado de M4 + intermedia + raíz (application/pem-certificate-chain).</li>
 *   <li>{@code GET /pki/crl}: CRL del Módulo 1 reenviada (para la Wallet, que solo ve el gateway).</li>
 * </ul>
 * Sin certificado aceptado, {@code /pki/chain} responde 404 (sin enrolar) o 503 (certificado rechazado).
 */
@RestController
public class PkiController {
    static final MediaType PEM_CHAIN = MediaType.parseMediaType("application/pem-certificate-chain");
    static final MediaType PKIX_CRL = MediaType.parseMediaType("application/pkix-crl");

    private final CertificateChainService chain;
    private final RevocationListRelay crl;

    public PkiController(CertificateChainService chain, RevocationListRelay crl) {
        this.chain = chain;
        this.crl = crl;
    }

    @GetMapping(value = "/pki/chain", produces = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Map<String, Object>> describe() {
        Map<String, Object> body = new LinkedHashMap<>(chain.describe());
        CertificateChainService.Status status = CertificateChainService.Status.valueOf((String) body.get("status"));
        if (status == CertificateChainService.Status.ENROLLED) {
            body.put("revocation", crl.revocation());
        }
        HttpStatus code = switch (status) {
            case ENROLLED -> HttpStatus.OK;
            case NOT_ENROLLED -> HttpStatus.NOT_FOUND;
            case REJECTED -> HttpStatus.SERVICE_UNAVAILABLE;
        };
        return ResponseEntity.status(code).body(body);
    }

    @GetMapping("/pki/chain.pem")
    public ResponseEntity<String> chainPem() {
        String pem = chain.chainPem();
        if (pem == null) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).contentType(MediaType.TEXT_PLAIN)
                    .body("M4 no tiene un certificado aceptado del Modulo 1\n");
        }
        return ResponseEntity.ok().contentType(PEM_CHAIN).body(pem);
    }

    @GetMapping("/pki/crl")
    public ResponseEntity<String> crl() {
        if (!crl.enabled()) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).contentType(MediaType.TEXT_PLAIN)
                    .body("Reenvio de la CRL del Modulo 1 no configurado (TICKET_PKI_CRL_URL)\n");
        }
        return crl.pem()
                .map(pem -> ResponseEntity.ok().contentType(PKIX_CRL).body(pem))
                .orElseGet(() -> ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).contentType(MediaType.TEXT_PLAIN)
                        .body("CRL del Modulo 1 no disponible\n"));
    }
}
