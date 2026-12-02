package com.ticketengine.api

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import com.ticketengine.config.M1JwtVerifierTest
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.web.client.TestRestTemplate
import org.springframework.http.HttpEntity
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpMethod
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.context.TestPropertySource
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyPair
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.time.Instant
import java.util.Base64
import java.util.UUID
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Rutas de la integración general: Wallet del titular con JWT del Módulo 1 y
 * padrón del validador (Módulo 6). El JWKS de M1 lo sirve un stub HTTP local.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@TestPropertySource(properties = ["ticket.demo-enabled=true"])
class IntegrationRoutesEndToEndTest @Autowired constructor(
    private val http: TestRestTemplate,
    private val json: ObjectMapper
) {
    private val adminToken by lazy { secret("ticket.admin-token") }
    private val walletToken by lazy { secret("ticket.wallet-token") }
    private val validatorToken by lazy { secret("ticket.validator-token") }
    private val qrSecret by lazy { secret("ticket.qr-session-secret") }
    private val b64 = Base64.getUrlEncoder().withoutPadding()

    @Test
    fun `titular autenticado con M1 recibe solo sus boletos con la SK_session derivada`() {
        val buyer = "usr-${UUID.randomUUID()}"
        val mine = demo(buyer)
        demo("usr-${UUID.randomUUID()}")

        val response = get("/api/wallet/me/tickets", m1Token(buyer))
        assertEquals(HttpStatus.OK, response.statusCode)
        val tickets = body(response).path("tickets")
        assertEquals(1, tickets.size())
        val item = tickets[0]
        assertEquals(mine, item.path("ticketId").asText())
        assertEquals(setOf("ticketId", "event", "date", "seat", "titular", "status", "signatureECDSA", "skSession"),
            item.fieldNames().asSequence().toSet())
        assertEquals(expectedSession(mine), item.path("skSession").asText())

        // La ruta de servicio sigue sin entregar la clave del QR.
        val service = body(get("/api/wallet/$buyer/tickets", walletToken)).path("tickets")[0]
        assertTrue(service.path("skSession").isMissingNode)
    }

    @Test
    fun `la ruta del titular rechaza credenciales que no son un JWT valido de M1`() {
        val buyer = "usr-${UUID.randomUUID()}"
        listOf(null, walletToken, adminToken, validatorToken, m1Token(buyer, signer = M1JwtVerifierTest.generate()),
            m1Token(buyer, audience = "ticket-wallet-access"), m1Token(buyer, expiresIn = -600)).forEach { credential ->
            assertEquals(HttpStatus.UNAUTHORIZED, get("/api/wallet/me/tickets", credential).statusCode)
        }
    }

    @Test
    fun `el validador recibe el padron con JWS y SK_session y su token no abre otras rutas`() {
        val id = demo("usr-${UUID.randomUUID()}")
        assertEquals(HttpStatus.UNAUTHORIZED, get("/api/validator/tickets", null).statusCode)
        assertEquals(HttpStatus.UNAUTHORIZED, get("/api/validator/tickets", walletToken).statusCode)
        assertEquals(HttpStatus.UNAUTHORIZED, get("/api/validator/tickets", adminToken).statusCode)
        assertEquals(HttpStatus.UNAUTHORIZED, get("/api/tickets", validatorToken).statusCode)

        val feed = body(get("/api/validator/tickets?limit=500&offset=0", validatorToken))
        val item = feed.path("items").first { it.path("ticketId").asText() == id }
        assertEquals(expectedSession(id), item.path("skSession").asText())
        assertEquals(3, item.path("token").asText().split('.').size)
        assertEquals(setOf("kty", "crv", "x", "y"), feed.path("publicKeyJwk").fieldNames().asSequence().toSet())
        assertEquals(HttpStatus.BAD_REQUEST, get("/api/validator/tickets?limit=0", validatorToken).statusCode)
    }

    private fun demo(buyerId: String): String {
        val start = Instant.now().plusSeconds(86_400).epochSecond
        val request = mapOf(
            "paymentId" to "pay-${UUID.randomUUID()}", "eventId" to "evt-integracion", "buyerId" to buyerId,
            "seatId" to "S-${UUID.randomUUID().toString().take(12)}", "eventName" to "Integración general",
            "venue" to "Auditorio", "eventStartsAt" to Instant.ofEpochSecond(start).toString(),
            "eventEndsAt" to Instant.ofEpochSecond(start + 7200).toString(), "amountMinor" to 1000,
            "currency" to "MXN", "paymentStatus" to "PAID"
        )
        val headers = HttpHeaders().apply { setBearerAuth(adminToken); contentType = MediaType.APPLICATION_JSON }
        val response = http.exchange("/api/demo/tickets", HttpMethod.POST, HttpEntity(json.writeValueAsBytes(request), headers), String::class.java)
        assertEquals(HttpStatus.CREATED, response.statusCode)
        return body(response).path("ticket").path("ticketId").asText()
    }

    private fun m1Token(sub: String, signer: KeyPair = M1_KEYS, audience: String = "boletera-api", expiresIn: Long = 900): String {
        val now = Instant.now().epochSecond
        val header = mapOf("alg" to "ES256", "typ" to "JWT", "kid" to KID)
        val claims = mapOf("sub" to sub, "role" to "buyer", "iss" to ISSUER, "aud" to audience, "iat" to now,
            "nbf" to now, "exp" to now + expiresIn, "jti" to UUID.randomUUID().toString(), "idh" to "x")
        val input = b64.encodeToString(json.writeValueAsBytes(header)) + "." + b64.encodeToString(json.writeValueAsBytes(claims))
        val signature = Signature.getInstance("SHA256withECDSAinP1363Format").apply {
            initSign(signer.private); update(input.toByteArray(Charsets.US_ASCII))
        }.sign()
        return input + "." + b64.encodeToString(signature)
    }

    private fun expectedSession(ticketId: String): String {
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(qrSecret.toByteArray(), "HmacSHA256")) }
        return b64.encodeToString(mac.doFinal("m5-qr-session-v1|$ticketId".toByteArray()))
    }

    private fun get(path: String, token: String?): ResponseEntity<String> =
        http.exchange(path, HttpMethod.GET, HttpEntity<Any>(HttpHeaders().apply { token?.let { setBearerAuth(it) } }), String::class.java)

    private fun body(response: ResponseEntity<String>): JsonNode = json.readTree(response.body)

    private fun secret(name: String): String = Files.readString(Path.of("/run/secrets/$name")).trim()

    companion object {
        private const val KID = "m1-test-kid"
        private const val ISSUER = "https://auth.boletera.local"
        private val M1_KEYS: KeyPair = M1JwtVerifierTest.generate()
        private val server: HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/.well-known/jwks.json") { exchange ->
                val point = (M1_KEYS.public as ECPublicKey).w
                val enc = Base64.getUrlEncoder().withoutPadding()
                val bytes = ObjectMapper().writeValueAsBytes(mapOf("keys" to listOf(mapOf(
                    "kty" to "EC", "crv" to "P-256", "kid" to KID, "alg" to "ES256", "use" to "sig",
                    "x" to enc.encodeToString(M1JwtVerifierTest.unsigned32(point.affineX)),
                    "y" to enc.encodeToString(M1JwtVerifierTest.unsigned32(point.affineY))
                ))))
                exchange.responseHeaders.add("Content-Type", "application/json")
                exchange.sendResponseHeaders(200, bytes.size.toLong())
                exchange.responseBody.use { it.write(bytes) }
            }
            start()
        }

        @JvmStatic
        @DynamicPropertySource
        fun m1Properties(registry: DynamicPropertyRegistry) {
            registry.add("ticket.m1.jwks-url") { "http://127.0.0.1:${server.address.port}/.well-known/jwks.json" }
            registry.add("ticket.m1.issuer") { ISSUER }
        }

        @JvmStatic
        @AfterAll
        fun stop() = server.stop(0)
    }
}
