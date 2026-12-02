package com.ticketengine.crypto

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PublicKey
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64

/**
 * PKI de PRUEBA para las pruebas de M4: codificador DER mínimo que emite certificados y CRL con las
 * mismas extensiones que el Módulo 1 (modulos/m1-auth/app/crypto/ca.py). Solo para pruebas.
 */
object TestPki {
    private const val ECDSA_SHA256 = "1.2.840.10045.4.3.2"
    const val EVENT_SIGNING = "1.3.6.1.4.1.55555.1.1"
    const val CLIENT_AUTH = "1.3.6.1.5.5.7.3.2"

    fun keyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

    class Ca(val name: String, val keys: KeyPair, val certificate: X509Certificate)

    fun root(name: String = "Boletera TTP Root CA", keys: KeyPair = keyPair()): Ca =
        Ca(name, keys, certificate(name, keys.public, name, keys, BigInteger.valueOf(0x1001), ca = 1))

    fun intermediate(root: Ca, name: String = "Boletera M1 Intermedia de Eventos", keys: KeyPair = keyPair()): Ca =
        Ca(name, keys, certificate(name, keys.public, root.name, root.keys, BigInteger.valueOf(0x2001), ca = 0))

    fun leaf(issuer: Ca, publicKey: PublicKey, serial: BigInteger = BigInteger.valueOf(0x4A8F12C90E1BL),
             eku: String = EVENT_SIGNING, notBefore: Instant = Instant.now().minusSeconds(60),
             notAfter: Instant = Instant.now().plusSeconds(86_400L * 120)): X509Certificate =
        certificate("m4-tickets", publicKey, issuer.name, issuer.keys, serial, ca = null, eku = eku,
            notBefore = notBefore, notAfter = notAfter)

    fun crl(issuer: Ca, number: Long, vararg revoked: BigInteger): ByteArray {
        val now = Instant.now()
        val entries = if (revoked.isEmpty()) ByteArray(0)
        else seq(*revoked.map { seq(integer(it), time(now.minusSeconds(30))) }.toTypedArray())
        val tbs = seq(
            integer(BigInteger.ONE), seq(oid(ECDSA_SHA256)), name(issuer.name), time(now.minusSeconds(60)),
            time(now.plusSeconds(86_400)), entries,
            tlv(0xa0, seq(seq(oid("2.5.29.20"), tlv(0x04, integer(BigInteger.valueOf(number))))))
        )
        return seq(tbs, seq(oid(ECDSA_SHA256)), bitString(sign(issuer.keys, tbs)))
    }

    fun pem(vararg certificates: X509Certificate): String = certificates.joinToString("") {
        "-----BEGIN CERTIFICATE-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(it.encoded) +
            "\n-----END CERTIFICATE-----\n"
    }

    fun crlPem(vararg crls: ByteArray): String = crls.joinToString("") {
        "-----BEGIN X509 CRL-----\n" + Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(it) +
            "\n-----END X509 CRL-----\n"
    }

    private fun certificate(subject: String, publicKey: PublicKey, issuer: String, issuerKeys: KeyPair, serial: BigInteger,
                            ca: Int?, eku: String? = null, notBefore: Instant = Instant.now().minusSeconds(300),
                            notAfter: Instant = Instant.now().plusSeconds(86_400L * 365)): X509Certificate {
        val extensions = mutableListOf<ByteArray>()
        if (ca != null) {
            extensions += extension("2.5.29.19", true, seq(bool(true), integer(BigInteger.valueOf(ca.toLong()))))
            extensions += extension("2.5.29.15", true, tlv(0x03, byteArrayOf(1, 0x06))) // keyCertSign + cRLSign
        } else {
            extensions += extension("2.5.29.19", true, seq())
            extensions += extension("2.5.29.15", true, tlv(0x03, byteArrayOf(7, 0x80.toByte()))) // digitalSignature
            extensions += extension("2.5.29.37", false, seq(oid(eku!!)))
        }
        val tbs = seq(
            tlv(0xa0, integer(BigInteger.TWO)), integer(serial), seq(oid(ECDSA_SHA256)), name(issuer),
            seq(time(notBefore), time(notAfter)), name(subject), publicKey.encoded,
            tlv(0xa3, seq(*extensions.toTypedArray()))
        )
        val der = seq(tbs, seq(oid(ECDSA_SHA256)), bitString(sign(issuerKeys, tbs)))
        return CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(der)) as X509Certificate
    }

    private fun sign(keys: KeyPair, data: ByteArray): ByteArray =
        Signature.getInstance("SHA256withECDSA").run { initSign(keys.private); update(data); sign() }

    private fun extension(id: String, critical: Boolean, value: ByteArray): ByteArray =
        if (critical) seq(oid(id), bool(true), tlv(0x04, value)) else seq(oid(id), tlv(0x04, value))

    private fun name(cn: String) = seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(0x0c, cn.toByteArray()))))

    private fun time(instant: Instant): ByteArray =
        tlv(0x17, DateTimeFormatter.ofPattern("yyMMddHHmmss'Z'").withZone(ZoneOffset.UTC).format(instant).toByteArray())

    private fun bool(value: Boolean) = tlv(0x01, byteArrayOf(if (value) 0xff.toByte() else 0))
    private fun integer(value: BigInteger) = tlv(0x02, value.toByteArray())
    private fun bitString(bytes: ByteArray) = tlv(0x03, byteArrayOf(0) + bytes)
    private fun seq(vararg parts: ByteArray) = tlv(0x30, parts.fold(ByteArray(0)) { acc, b -> acc + b })

    private fun oid(dotted: String): ByteArray {
        val arcs = dotted.split('.').map { it.toLong() }
        val out = ByteArrayOutputStream()
        out.write((arcs[0] * 40 + arcs[1]).toInt())
        for (arc in arcs.drop(2)) {
            val chunks = mutableListOf<Int>()
            var v = arc
            do { chunks += (v and 0x7f).toInt(); v = v shr 7 } while (v > 0)
            chunks.reversed().forEachIndexed { i, c -> out.write(if (i < chunks.size - 1) c or 0x80 else c) }
        }
        return tlv(0x06, out.toByteArray())
    }

    private fun tlv(tag: Int, content: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(tag)
        val n = content.size
        when {
            n < 0x80 -> out.write(n)
            n < 0x100 -> { out.write(0x81); out.write(n) }
            else -> { out.write(0x82); out.write(n shr 8); out.write(n and 0xff) }
        }
        out.write(content)
        return out.toByteArray()
    }
}
