package com.ticketengine.config

import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.jupiter.api.Test
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.Base64
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/** Casos positivos y negativos del access token del Módulo 1 (mismos que su middleware). */
class M1JwtVerifierTest {
    private val json = ObjectMapper()
    private val b64 = Base64.getUrlEncoder().withoutPadding()
    private val now = Instant.parse("2026-12-01T12:00:00Z")
    private val clock = Clock.fixed(now, ZoneOffset.UTC)
    private val keys = generate()
    private val other = generate()
    private val verifier = M1JwtVerifier({ jwks(keys, "kid-1") }, ISS, AUD, clock)

    @Test
    fun `token valido de M1 entrega el sub`() {
        assertEquals("3f9c2a10-user", verifier.subject(token()).orElseThrow())
        assertEquals("3f9c2a10-user", verifier.subject(token(claims = base() + ("aud" to listOf("otra", AUD)))).orElseThrow())
    }

    @Test
    fun `rechaza firmas, algoritmos y claims invalidos`() {
        val rejected = listOf(
            token(signer = other),
            token(header = mapOf("alg" to "HS256", "kid" to "kid-1", "typ" to "JWT")),
            token(header = mapOf("alg" to "none", "kid" to "kid-1", "typ" to "JWT")),
            token(header = mapOf("alg" to "ES256", "kid" to "desconocido", "typ" to "JWT")),
            token(header = mapOf("alg" to "ES256", "kid" to "kid-1", "jwk" to mapOf("kty" to "EC"))),
            token(claims = base() + ("iss" to "https://otro")),
            token(claims = base() + ("aud" to "ticket-wallet-access")),
            token(claims = base() + ("exp" to now.epochSecond - 120)),
            token(claims = base() + ("nbf" to now.epochSecond + 300)),
            token(claims = base() - "sub"),
            token(claims = base() + ("sub" to "../../admin")),
            token().dropLast(2) + "AA",
            "no.es.jwt",
            ""
        )
        rejected.forEachIndexed { index, value -> assertTrue(verifier.subject(value).isEmpty, "Caso $index aceptado") }
    }

    @Test
    fun `JWKS caido no abre la ruta`() {
        val down = M1JwtVerifier({ throw IllegalStateException("sin red") }, ISS, AUD, clock)
        assertTrue(down.subject(token()).isEmpty)
    }

    private fun base(): Map<String, Any> = mapOf(
        "sub" to "3f9c2a10-user", "role" to "buyer", "iss" to ISS, "aud" to AUD,
        "iat" to now.epochSecond, "nbf" to now.epochSecond, "exp" to now.epochSecond + 900, "jti" to "j1", "idh" to "h"
    )

    private fun token(
        header: Map<String, Any> = mapOf("alg" to "ES256", "kid" to "kid-1", "typ" to "JWT"),
        claims: Map<String, Any> = base(),
        signer: KeyPair = keys
    ): String {
        val input = b64.encodeToString(json.writeValueAsBytes(header)) + "." + b64.encodeToString(json.writeValueAsBytes(claims))
        val signature = Signature.getInstance("SHA256withECDSAinP1363Format").apply {
            initSign(signer.private)
            update(input.toByteArray(Charsets.US_ASCII))
        }.sign()
        return input + "." + b64.encodeToString(signature)
    }

    private fun jwks(pair: KeyPair, kid: String): String {
        val point = (pair.public as ECPublicKey).w
        return json.writeValueAsString(mapOf("keys" to listOf(mapOf(
            "kty" to "EC", "crv" to "P-256", "alg" to "ES256", "use" to "sig", "kid" to kid,
            "x" to b64.encodeToString(unsigned32(point.affineX)), "y" to b64.encodeToString(unsigned32(point.affineY))
        ))))
    }

    companion object {
        const val ISS = "https://auth.boletera.local"
        const val AUD = "boletera-api"

        fun generate(): KeyPair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

        fun unsigned32(value: BigInteger): ByteArray {
            val bytes = value.toByteArray()
            val trimmed = if (bytes.size == 33) bytes.copyOfRange(1, 33) else bytes
            return ByteArray(32 - trimmed.size) + trimmed
        }
    }
}
