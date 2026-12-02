package com.ticketengine.api

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import com.ticketengine.config.M1JwtVerifierTest
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Test
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.web.client.TestRestTemplate
import org.springframework.dao.DataAccessException
import org.springframework.http.HttpEntity
import org.springframework.http.HttpHeaders
import org.springframework.http.HttpMethod
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.DynamicPropertyRegistry
import org.springframework.test.context.DynamicPropertySource
import org.springframework.test.context.TestPropertySource
import java.net.InetSocketAddress
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import java.security.KeyPair
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.sql.DriverManager
import java.sql.SQLException
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.Base64
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Punto 3 de la integración: el validador (Módulo 6) reporta el ingreso en puerta y el
 * boleto deja de mostrarse ACTIVO en la Wallet (Módulo 5) y aparece USED en el padrón.
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@TestPropertySource(properties = ["ticket.demo-enabled=true"])
class TicketEntryEndToEndTest @Autowired constructor(
    private val http: TestRestTemplate,
    private val json: ObjectMapper,
    private val jdbc: JdbcTemplate,
    @Value("\${spring.datasource.url}") private val databaseUrl: String,
    @Value("\${test.bootstrap.password}") private val bootstrapPassword: String
) {
    private val adminToken by lazy { secret("ticket.admin-token") }
    private val walletToken by lazy { secret("ticket.wallet-token") }
    private val validatorToken by lazy { secret("ticket.validator-token") }
    private val b64 = Base64.getUrlEncoder().withoutPadding()

    @Test
    fun `el ingreso exige el token del validador y la forma exacta de la ruta`() {
        val id = demo("usr-${UUID.randomUUID()}").first
        val body = entry("PUERTA-NORTE-01", "SCANNER-01", Instant.now())
        for (credential in listOf(null, walletToken, adminToken, "token-invalido-de-prueba-con-32-bytes!!")) {
            assertEquals(HttpStatus.UNAUTHORIZED, post("/api/validator/tickets/$id/entries", body, credential).statusCode)
        }
        // Variantes que no son la ruta canónica caen en el control administrativo (deny-by-default).
        listOf("/api/validator/tickets/${id.uppercase()}/entries", "/api/validator/tickets/$id/entries/extra",
            "/api/validator/tickets;x=1/$id/entries", "/api/validator/tickets/$id%2Fentries").forEach { variant ->
            val result = http.exchange(URI.create(http.rootUri + variant), HttpMethod.POST,
                HttpEntity(body, headers(validatorToken)), String::class.java)
            assertFalse(result.statusCode.is2xxSuccessful, "La credencial del validador no abre $variant")
        }
        assertEquals(HttpStatus.UNAUTHORIZED, get("/api/validator/tickets/$id/entries", validatorToken).statusCode)
        // El token del validador sigue sin abrir rutas administrativas.
        assertEquals(HttpStatus.UNAUTHORIZED, get("/api/tickets/$id", validatorToken).statusCode)
        assertEquals(HttpStatus.CREATED, post("/api/validator/tickets/$id/entries", body, validatorToken).statusCode)
    }

    @Test
    fun `el mismo ingreso es idempotente y uno distinto es conflicto`() {
        val id = demo("usr-${UUID.randomUUID()}").first
        val usedAt = Instant.now().truncatedTo(ChronoUnit.MILLIS).minusSeconds(5)
        val body = entry("PUERTA-NORTE-01", "SCANNER-EXPO-01", usedAt)

        val first = post("/api/validator/tickets/$id/entries", body, validatorToken)
        assertEquals(HttpStatus.CREATED, first.statusCode)
        val created = body(first)
        assertEquals(setOf("ticketId", "gateId", "scannerId", "usedAt", "recordedAt", "replayed"),
            created.fieldNames().asSequence().toSet())
        assertEquals(id, created.path("ticketId").asText())
        assertEquals("PUERTA-NORTE-01", created.path("gateId").asText())
        assertEquals("SCANNER-EXPO-01", created.path("scannerId").asText())
        assertEquals(usedAt, Instant.parse(created.path("usedAt").asText()))
        assertFalse(created.path("replayed").asBoolean())

        val replay = post("/api/validator/tickets/$id/entries", body, validatorToken)
        assertEquals(HttpStatus.OK, replay.statusCode)
        assertTrue(body(replay).path("replayed").asBoolean())
        assertEquals(created.path("recordedAt").asText(), body(replay).path("recordedAt").asText(), "Devuelve el registro existente")

        // Otra puerta, otro escáner u otra hora: el boleto ya tiene un ingreso distinto.
        listOf(entry("PUERTA-SUR-02", "SCANNER-EXPO-01", usedAt), entry("PUERTA-NORTE-01", "SCANNER-02", usedAt),
            entry("PUERTA-NORTE-01", "SCANNER-EXPO-01", usedAt.plusSeconds(1))).forEach { other ->
            val conflict = post("/api/validator/tickets/$id/entries", other, validatorToken)
            assertEquals(HttpStatus.CONFLICT, conflict.statusCode)
            assertEquals("ENTRY_CONFLICT", body(conflict).path("code").asText())
        }
        assertEquals(1, jdbc.queryForObject("SELECT count(*) FROM ticket_entries WHERE ticket_id = ?::uuid", Int::class.java, id))
    }

    @Test
    fun `boleto inexistente responde 404 y cuerpos invalidos 400`() {
        val missing = post("/api/validator/tickets/${UUID.randomUUID()}/entries",
            entry("PUERTA-NORTE-01", "SCANNER-01", Instant.now()), validatorToken)
        assertEquals(HttpStatus.NOT_FOUND, missing.statusCode)
        assertEquals("TICKET_NOT_FOUND", body(missing).path("code").asText())

        val id = demo("usr-${UUID.randomUUID()}").first
        val now = Instant.now().toString()
        listOf(
            """{"gateId":"PUERTA 1","scannerId":"S-1","usedAt":"$now"}""",
            """{"gateId":"P-1","scannerId":"","usedAt":"$now"}""",
            """{"gateId":"P-1","scannerId":"S-1","usedAt":1700000000}""",
            """{"gateId":"P-1","scannerId":"S-1","usedAt":"ayer"}""",
            """{"gateId":"P-1","scannerId":"S-1"}""",
            """{"gateId":null,"scannerId":"S-1","usedAt":"$now"}""",
            """{"gateId":"P-1","scannerId":"S-1","usedAt":"$now","extra":true}""",
            """{"gateId":"P-1","gateId":"P-2","scannerId":"S-1","usedAt":"$now"}""",
            """{"gateId":"P-1","scannerId":"S-1","usedAt":"$now"} {}""",
            """{"gateId":"P-1","scannerId":"S-1","usedAt":"${Instant.now().plusSeconds(3600)}"}""",
            """{"gateId":"P-1","scannerId":"S-1","usedAt":"${Instant.now().minusSeconds(86_400)}"}""",
            "null"
        ).forEach { invalid ->
            val result = post("/api/validator/tickets/$id/entries", invalid.toByteArray(), validatorToken)
            assertEquals(HttpStatus.BAD_REQUEST, result.statusCode, invalid)
        }
        assertEquals(0, jdbc.queryForObject("SELECT count(*) FROM ticket_entries WHERE ticket_id = ?::uuid", Int::class.java, id))
    }

    @Test
    fun `reportes simultaneos registran exactamente un ingreso`() {
        val same = demo("usr-${UUID.randomUUID()}").first
        val body = entry("PUERTA-NORTE-01", "SCANNER-01", Instant.now())
        val different = demo("usr-${UUID.randomUUID()}").first
        val pool = Executors.newFixedThreadPool(6)
        try {
            val identical = pool.invokeAll(List(6) { Callable { post("/api/validator/tickets/$same/entries", body, validatorToken) } })
                .map { it.get().statusCode }
            assertEquals(1, identical.count { it == HttpStatus.CREATED })
            assertEquals(5, identical.count { it == HttpStatus.OK })

            val gates = pool.invokeAll(List(6) { n ->
                Callable { post("/api/validator/tickets/$different/entries", entry("PUERTA-$n", "SCANNER-$n", Instant.now()), validatorToken) }
            }).map { it.get().statusCode }
            assertEquals(1, gates.count { it == HttpStatus.CREATED })
            assertEquals(5, gates.count { it == HttpStatus.CONFLICT })
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `la Wallet muestra USADO y el padron USED despues del ingreso`() {
        val buyer = "usr-${UUID.randomUUID()}"
        val (used, _) = demo(buyer)
        val (unused, _) = demo(buyer)
        val usedAt = Instant.now().truncatedTo(ChronoUnit.MILLIS)

        fun walletStatus(token: String?, path: String) = body(get(path, token)).path("tickets")
            .associate { it.path("ticketId").asText() to it }
        assertEquals("ACTIVO", walletStatus(walletToken, "/api/wallet/$buyer/tickets").getValue(used).path("status").asText())

        assertEquals(HttpStatus.CREATED, post("/api/validator/tickets/$used/entries",
            entry("PUERTA-NORTE-01", "SCANNER-01", usedAt), validatorToken).statusCode)

        val service = walletStatus(walletToken, "/api/wallet/$buyer/tickets")
        assertEquals("USADO", service.getValue(used).path("status").asText())
        assertEquals("ACTIVO", service.getValue(unused).path("status").asText())
        // El contrato de la ruta de servicio no cambia: mismos campos, sin skSession.
        assertEquals(setOf("ticketId", "event", "date", "seat", "titular", "status", "signatureECDSA"),
            service.getValue(used).fieldNames().asSequence().toSet())

        val mine = walletStatus(m1Token(buyer), "/api/wallet/me/tickets")
        assertEquals("USADO", mine.getValue(used).path("status").asText())
        assertEquals("ACTIVO", mine.getValue(unused).path("status").asText())
        assertEquals(setOf("ticketId", "event", "date", "seat", "titular", "status", "signatureECDSA", "skSession"),
            mine.getValue(used).fieldNames().asSequence().toSet())

        val feed = body(get("/api/validator/tickets?limit=500&offset=0", validatorToken)).path("items")
        val usedItem = feed.first { it.path("ticketId").asText() == used }
        assertEquals("USED", usedItem.path("status").asText())
        assertEquals(usedAt, Instant.parse(usedItem.path("usedAt").asText()))
        assertEquals("PUERTA-NORTE-01", usedItem.path("usedGate").asText())
        val unusedItem = feed.first { it.path("ticketId").asText() == unused }
        assertEquals("ISSUED", unusedItem.path("status").asText())
        assertTrue(unusedItem.path("usedAt").isNull)
        assertTrue(unusedItem.path("usedGate").isNull)
    }

    @Test
    fun `los ingresos son inmutables para el rol de la aplicacion y para el propietario`() {
        assertEquals("ticket_engine_app", jdbc.queryForObject("SELECT current_user", String::class.java))
        for (privilege in listOf("SELECT", "INSERT")) {
            assertTrue(jdbc.queryForObject("SELECT has_table_privilege(current_user, 'ticket_entries', ?)", Boolean::class.java, privilege)!!)
        }
        for (privilege in listOf("UPDATE", "DELETE", "TRUNCATE", "TRIGGER", "REFERENCES")) {
            assertFalse(jdbc.queryForObject("SELECT has_table_privilege(current_user, 'ticket_entries', ?)", Boolean::class.java, privilege)!!)
        }
        val id = demo("usr-${UUID.randomUUID()}").first
        assertEquals(HttpStatus.CREATED, post("/api/validator/tickets/$id/entries",
            entry("PUERTA-NORTE-01", "SCANNER-01", Instant.now()), validatorToken).statusCode)
        assertFailsWith<DataAccessException> { jdbc.update("UPDATE ticket_entries SET gate_id = 'otra' WHERE ticket_id = ?::uuid", id) }
        assertFailsWith<DataAccessException> { jdbc.update("DELETE FROM ticket_entries WHERE ticket_id = ?::uuid", id) }
        assertFailsWith<DataAccessException> { jdbc.execute("TRUNCATE ticket_entries") }

        // Credenciales solo de la base de pruebas aislada.
        assertTrue(databaseUrl.contains("ticket_engine_test"))
        DriverManager.getConnection(databaseUrl, "ticket_engine", bootstrapPassword).use { owner ->
            owner.prepareStatement("UPDATE ticket_entries SET gate_id = 'otra' WHERE ticket_id = ?::uuid").use { statement ->
                statement.setString(1, id)
                assertFailsWith<SQLException> { statement.executeUpdate() }
            }
            owner.prepareStatement("DELETE FROM ticket_entries WHERE ticket_id = ?::uuid").use { statement ->
                statement.setString(1, id)
                assertFailsWith<SQLException> { statement.executeUpdate() }
            }
            owner.createStatement().use { statement -> assertFailsWith<SQLException> { statement.execute("TRUNCATE ticket_entries") } }
        }
        assertEquals("PUERTA-NORTE-01",
            jdbc.queryForObject("SELECT gate_id FROM ticket_entries WHERE ticket_id = ?::uuid", String::class.java, id))
    }

    /** Emite un boleto de demostración; devuelve (ticketId, buyerId). */
    private fun demo(buyerId: String): Pair<String, String> {
        val start = Instant.now().plusSeconds(86_400).epochSecond
        val request = mapOf(
            "paymentId" to "pay-${UUID.randomUUID()}", "eventId" to "evt-ingresos", "buyerId" to buyerId,
            "seatId" to "S-${UUID.randomUUID().toString().take(12)}", "eventName" to "Ingresos en puerta",
            "venue" to "Auditorio", "eventStartsAt" to Instant.ofEpochSecond(start).toString(),
            "eventEndsAt" to Instant.ofEpochSecond(start + 7200).toString(), "amountMinor" to 1000,
            "currency" to "MXN", "paymentStatus" to "PAID"
        )
        val response = http.exchange("/api/demo/tickets", HttpMethod.POST,
            HttpEntity(json.writeValueAsBytes(request), headers(adminToken)), String::class.java)
        assertEquals(HttpStatus.CREATED, response.statusCode)
        return body(response).path("ticket").path("ticketId").asText() to buyerId
    }

    private fun entry(gateId: String, scannerId: String, usedAt: Instant): ByteArray =
        json.writeValueAsBytes(linkedMapOf("gateId" to gateId, "scannerId" to scannerId, "usedAt" to usedAt.toString()))

    private fun headers(token: String?) = HttpHeaders().apply {
        token?.let { setBearerAuth(it) }
        contentType = MediaType.APPLICATION_JSON
    }

    private fun post(path: String, body: ByteArray, token: String?): ResponseEntity<String> =
        http.exchange(path, HttpMethod.POST, HttpEntity(body, headers(token)), String::class.java)

    private fun get(path: String, token: String?): ResponseEntity<String> =
        http.exchange(path, HttpMethod.GET, HttpEntity<Any>(HttpHeaders().apply { token?.let { setBearerAuth(it) } }), String::class.java)

    private fun body(response: ResponseEntity<String>): JsonNode = json.readTree(response.body)

    private fun secret(name: String): String = Files.readString(Path.of("/run/secrets/$name")).trim()

    private fun m1Token(sub: String, signer: KeyPair = M1_KEYS): String {
        val now = Instant.now().epochSecond
        val header = mapOf("alg" to "ES256", "typ" to "JWT", "kid" to KID)
        val claims = mapOf("sub" to sub, "role" to "buyer", "iss" to ISSUER, "aud" to "boletera-api", "iat" to now,
            "nbf" to now, "exp" to now + 900, "jti" to UUID.randomUUID().toString())
        val input = b64.encodeToString(json.writeValueAsBytes(header)) + "." + b64.encodeToString(json.writeValueAsBytes(claims))
        val signature = Signature.getInstance("SHA256withECDSAinP1363Format").apply {
            initSign(signer.private); update(input.toByteArray(Charsets.US_ASCII))
        }.sign()
        return input + "." + b64.encodeToString(signature)
    }

    companion object {
        private const val KID = "m1-entries-kid"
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
