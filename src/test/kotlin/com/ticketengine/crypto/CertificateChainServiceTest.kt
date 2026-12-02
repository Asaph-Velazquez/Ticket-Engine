package com.ticketengine.crypto

import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.math.BigInteger
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.security.cert.CertificateFactory
import java.time.Clock
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Certificado y cadena del Módulo 1 para la llave de M4 (Punto 4), con una PKI de prueba en memoria. */
class CertificateChainServiceTest {
    @TempDir
    lateinit var dir: Path

    private val keys = TestPki.keyPair()
    private val crypto = TicketCryptoService(keys.private, keys.public)
    private val root = TestPki.root()
    private val events = TestPki.intermediate(root)

    private class MutableClock(var now: Instant) : Clock() {
        override fun getZone(): ZoneId = ZoneOffset.UTC
        override fun withZone(zone: ZoneId?): Clock = this
        override fun instant(): Instant = now
    }

    private fun write(certificatePem: String?, chainPem: String?) {
        certificatePem?.let { Files.writeString(dir.resolve("certificate.pem"), it) }
        chainPem?.let { Files.writeString(dir.resolve("ca-chain.pem"), it) }
    }

    private fun service(clock: Clock = Clock.systemUTC()) =
        CertificateChainService(crypto, dir.resolve("certificate.pem"), dir.resolve("ca-chain.pem"), clock)

    @Test
    fun `sin certificado M4 firma como antes y lo informa`() {
        val chain = service()
        assertEquals(CertificateChainService.Status.NOT_ENROLLED, chain.current().status())
        assertNull(chain.chainPem())
        assertFalse(chain.jwk().containsKey("x5c"))
        assertEquals(crypto.publicJwk(), chain.jwk())
    }

    @Test
    fun `certificado de la llave de M4 se publica con la cadena ordenada y x5c`() {
        val leaf = TestPki.leaf(events, keys.public)
        write(TestPki.pem(leaf), TestPki.pem(root.certificate, events.certificate)) // orden del archivo distinto
        val chain = service()
        val snapshot = chain.current()
        assertEquals(CertificateChainService.Status.ENROLLED, snapshot.status(), snapshot.message())
        assertEquals(listOf(leaf, events.certificate, root.certificate), snapshot.chain())

        val jwk = chain.jwk()
        @Suppress("UNCHECKED_CAST")
        val x5c = jwk["x5c"] as List<String>
        assertEquals(3, x5c.size)
        assertTrue(Base64.getDecoder().decode(x5c[0]).contentEquals(leaf.encoded))
        assertEquals(crypto.keyId(), jwk["kid"])
        assertTrue(jwk.containsKey("x5t#S256"))

        val pem = chain.chainPem()!!
        val parsed = CertificateFactory.getInstance("X.509").generateCertificates(pem.byteInputStream())
        assertEquals(listOf(leaf, events.certificate, root.certificate), parsed.toList())
        val description = chain.describe()
        assertEquals("4a8f12c90e1b", description["serialNumber"])
        assertEquals(true, description["currentlyValid"])
        assertEquals(CertificateChainService.EVENT_SIGNING_EKU, description["extendedKeyUsage"])
    }

    @Test
    fun `certificado que no corresponde a la llave de M4 se rechaza y no se publica`() {
        write(TestPki.pem(TestPki.leaf(events, TestPki.keyPair().public)), TestPki.pem(events.certificate, root.certificate))
        val chain = service()
        assertEquals(CertificateChainService.Status.REJECTED, chain.current().status())
        assertTrue(chain.current().message().contains("no corresponde a la llave"))
        assertNull(chain.chainPem())
        assertFalse(chain.jwk().containsKey("x5c"))
    }

    @Test
    fun `EKU distinto de firma de eventos o emisor ajeno a la cadena se rechazan`() {
        write(TestPki.pem(TestPki.leaf(events, keys.public, eku = TestPki.CLIENT_AUTH)), TestPki.pem(events.certificate, root.certificate))
        assertTrue(service().current().message().contains("EKU"))

        val rogue = TestPki.intermediate(TestPki.root()) // mismos nombres, otras llaves
        write(TestPki.pem(TestPki.leaf(rogue, keys.public)), TestPki.pem(events.certificate, root.certificate))
        val chain = service()
        assertEquals(CertificateChainService.Status.REJECTED, chain.current().status())
        assertTrue(chain.current().message().contains("Ninguna CA"))
    }

    @Test
    fun `el enrolamiento con M4 en marcha se detecta sin reiniciar`() {
        val clock = MutableClock(Instant.now())
        val chain = service(clock)
        assertEquals(CertificateChainService.Status.NOT_ENROLLED, chain.current().status())
        write(TestPki.pem(TestPki.leaf(events, keys.public)), TestPki.pem(events.certificate, root.certificate))
        clock.now = clock.now.plus(Duration.ofSeconds(11))
        assertEquals(CertificateChainService.Status.ENROLLED, chain.current().status())
    }

    @Test
    fun `certificado vencido se publica marcado como no vigente`() {
        val leaf = TestPki.leaf(events, keys.public, notBefore = Instant.now().minusSeconds(86_400L * 10),
            notAfter = Instant.now().minusSeconds(86_400))
        write(TestPki.pem(leaf), TestPki.pem(events.certificate, root.certificate))
        val chain = service()
        assertTrue(chain.current().message().contains("venció"))
        assertEquals(false, chain.describe()["currentlyValid"])
    }

    @Test
    fun `reenvio de la CRL de M1 solo con CRL firmadas por la cadena e informa la revocacion`() {
        val serial = BigInteger.valueOf(0x4A8F12C90E1BL)
        write(TestPki.pem(TestPki.leaf(events, keys.public, serial = serial)), TestPki.pem(events.certificate, root.certificate))
        val chain = service()
        var body = TestPki.crlPem(TestPki.crl(events, 7, serial))
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/pki/crl") { exchange ->
            val bytes = body.toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}/pki/crl"
            val relay = RevocationListRelay(url, chain, Clock.systemUTC())
            assertTrue(relay.pem().orElseThrow().contains("BEGIN X509 CRL"))
            assertEquals(true, relay.revocation()["revoked"])

            body = TestPki.crlPem(TestPki.crl(TestPki.intermediate(TestPki.root()), 8)) // CRL falsificada
            val other = RevocationListRelay(url, chain, Clock.systemUTC())
            assertTrue(other.pem().isEmpty)

            body = TestPki.crlPem(TestPki.crl(events, 9))
            val clean = RevocationListRelay(url, chain, Clock.systemUTC())
            assertTrue(clean.pem().isPresent)
            assertEquals(false, clean.revocation()["revoked"])
        } finally {
            server.stop(0)
        }
        assertFalse(RevocationListRelay("", chain, Clock.systemUTC()).enabled())
    }
}
