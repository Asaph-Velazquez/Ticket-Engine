package com.ticketengine.api

import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import com.ticketengine.crypto.TestPki
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.web.client.TestRestTemplate
import org.springframework.http.HttpStatus
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import java.math.BigInteger
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyFactory
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Punto 4: M4 publica el certificado que el Módulo 1 emitió para su llave de firma (rutas públicas
 * /pki/chain, /pki/chain.pem y /pki/crl, y x5c en el JWKS). La PKI y la CRL de M1 son de prueba.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class PkiRoutesEndToEndTest @Autowired constructor(
    private val http: TestRestTemplate,
    private val json: ObjectMapper
) {
    @Test
    fun `cadena publica del certificado de M4 emitido por M1`() {
        http.getForEntity("/pki/crl", String::class.java) // carga la CRL de M1 en el reenvío
        val response = http.getForEntity("/pki/chain", String::class.java)
        assertEquals(HttpStatus.OK, response.statusCode)
        val body = json.readTree(response.body)
        assertEquals("ENROLLED", body.path("status").asText())
        assertEquals(SERIAL.toString(16), body.path("serialNumber").asText())
        assertEquals(3, body.path("x5c").size())
        val revoked = body.path("revocation").path("revoked")
        assertTrue(revoked.isBoolean && !revoked.booleanValue(), body.toString())
        assertTrue(body.path("certificatePem").asText().startsWith("-----BEGIN CERTIFICATE-----"))
        assertTrue(response.body!!.contains("PRIVATE").not())

        val pem = http.getForEntity("/pki/chain.pem", String::class.java)
        assertEquals(HttpStatus.OK, pem.statusCode)
        assertEquals("application/pem-certificate-chain", pem.headers.contentType.toString())
        assertEquals(3, Regex("BEGIN CERTIFICATE").findAll(pem.body!!).count())
    }

    @Test
    fun `el JWKS de M4 incluye x5c con la cadena hasta la raiz de M1`() {
        val keys = json.readTree(http.getForEntity("/.well-known/jwks.json", String::class.java).body).path("keys")
        assertEquals(1, keys.size())
        val x5c = keys[0].path("x5c")
        assertEquals(3, x5c.size())
        assertTrue(Base64.getDecoder().decode(x5c[0].asText()).contentEquals(LEAF.encoded))
        assertTrue(Base64.getDecoder().decode(x5c[2].asText()).contentEquals(ROOT.certificate.encoded))
        assertTrue(keys[0].hasNonNull("x5t#S256"))
        assertTrue(keys[0].path("d").isMissingNode)
    }

    @Test
    fun `M4 reenvia la CRL de M1 sin credenciales`() {
        val response = http.getForEntity("/pki/crl", String::class.java)
        assertEquals(HttpStatus.OK, response.statusCode)
        assertEquals("application/pkix-crl", response.headers.contentType.toString())
        assertTrue(response.body!!.contains("BEGIN X509 CRL"))
    }

    @Test
    fun `variantes de las rutas publicas siguen protegidas`() {
        listOf("/pki/chain/", "/pki/chain;x=1", "/pki/certificates", "/pki/crl.pem").forEach { path ->
            assertEquals(HttpStatus.UNAUTHORIZED, http.getForEntity(path, String::class.java).statusCode, path)
        }
    }

    companion object {
        private val SERIAL = BigInteger.valueOf(0x5A5A0001L)
        private val ROOT = TestPki.root()
        private val EVENTS = TestPki.intermediate(ROOT)
        private val M4_PUBLIC = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.getMimeDecoder().decode(
            Files.readString(Path.of("/run/keys/public.pem")).replace(Regex("-----[A-Z ]+-----"), ""))))
        private val LEAF = TestPki.leaf(EVENTS, M4_PUBLIC, serial = SERIAL)
        private val dir: Path = Files.createTempDirectory("m4-pki").also {
            Files.writeString(it.resolve("certificate.pem"), TestPki.pem(LEAF))
            Files.writeString(it.resolve("ca-chain.pem"), TestPki.pem(EVENTS.certificate, ROOT.certificate))
        }
        private val crlServer: HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/pki/crl") { exchange ->
                val bytes = TestPki.crlPem(TestPki.crl(EVENTS, 3, BigInteger.valueOf(99))).toByteArray()
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            start()
        }

        @JvmStatic
        @DynamicPropertySource
        fun pkiProperties(registry: DynamicPropertyRegistry) {
            registry.add("ticket.pki.certificate") { dir.resolve("certificate.pem").toString() }
            registry.add("ticket.pki.chain") { dir.resolve("ca-chain.pem").toString() }
            registry.add("ticket.pki.crl-url") { "http://127.0.0.1:${crlServer.address.port}/pki/crl" }
        }

        @JvmStatic
        @AfterAll
        fun stop() = crlServer.stop(0)
    }
}
