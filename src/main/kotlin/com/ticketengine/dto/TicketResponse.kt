package com.ticketengine.dto

import java.time.Instant
import java.util.UUID

data class TicketResponse(
    val ticketId: UUID,
    val paymentId: String,
    val eventId: String,
    val buyerId: String,
    val seatId: String,
    val eventName: String,
    val venue: String,
    val eventStartsAt: Instant,
    val eventEndsAt: Instant,
    val issuedAt: Instant,
    val expiresAt: Instant,
    val status: String,
    val token: String,
    val payloadHash: String,
    val keyId: String,
    val payloadJson: String,
    /** Nulos solo en boletos emitidos antes de la integración M2/M3. */
    val orderId: String? = null,
    val reservationId: String? = null
)

data class EmissionResult(val ticket: TicketResponse, val replayed: Boolean)

/**
 * Respuesta a M2 y M3. `status` es ISSUED cuando ya existe el boleto, o
 * PENDING_RESERVATION / PENDING_PAYMENT mientras falta el mensaje del otro módulo.
 */
data class IntakeResult(
    val status: String,
    val reservationId: String,
    val ticket: TicketResponse?,
    val replayed: Boolean
)

data class TicketPage(val items: List<TicketResponse>, val total: Long, val limit: Int, val offset: Int)
data class VerificationRequest(@field:jakarta.validation.constraints.NotBlank @field:jakarta.validation.constraints.Size(max = 24000) val token: String)
data class VerificationResponse(val valid: Boolean, val reason: String, val payload: Map<String, Any>? = null)
data class SystemResponse(val issuer: String, val audience: String, val keyId: String, val demoEnabled: Boolean)

/** Formato acordado con el Módulo 5 (Wallet). */
data class WalletResponse(val tickets: List<WalletTicket>, val publicKeyJwk: Map<String, Any>)

data class WalletTicket(
    val ticketId: String,
    val event: String,
    val date: String,
    val seat: String,
    val titular: String,
    val status: String,
    /** JWS ES256 completo; la Wallet lo verifica con publicKeyJwk. */
    val signatureECDSA: String,
    /**
     * Clave del QR dinámico (base64url, 32 bytes). Solo se entrega al titular autenticado con
     * su JWT del Módulo 1 (`/api/wallet/me/tickets`); en la ruta de servicio se omite.
     */
    @field:com.fasterxml.jackson.annotation.JsonInclude(com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
    val skSession: String? = null
)

/** Padrón que consume el validador de puertas (Módulo 6). */
data class ValidatorFeed(
    val items: List<ValidatorTicket>,
    val total: Long,
    val limit: Int,
    val offset: Int,
    val publicKeyJwk: Map<String, Any>
)

data class ValidatorTicket(
    val ticketId: String,
    val eventId: String,
    val eventName: String,
    val venue: String,
    val seatId: String,
    val buyerId: String,
    val eventStartsAt: java.time.Instant,
    val eventEndsAt: java.time.Instant,
    val issuedAt: java.time.Instant,
    /**
     * ISSUED, o USED cuando algún validador (Módulo 6) ya reportó el ingreso con
     * `POST /api/validator/tickets/{ticketId}/entries`. El consumo único en puerta sigue siendo de M6.
     */
    val status: String,
    /** JWS ES256 original del boleto. */
    val token: String,
    val skSession: String,
    /** Fecha del ingreso reportado; null mientras no haya ingreso. */
    val usedAt: java.time.Instant? = null,
    /** Puerta del ingreso reportado; null mientras no haya ingreso. */
    val usedGate: String? = null
)
