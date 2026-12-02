package com.ticketengine.application

import com.ticketengine.crypto.QrSessionKeyDeriver
import com.ticketengine.crypto.TicketCryptoService
import com.ticketengine.domain.TicketValidationException
import com.ticketengine.dto.EXTERNAL_ID
import com.ticketengine.dto.TicketEntry
import com.ticketengine.dto.TicketResponse
import com.ticketengine.dto.ValidatorFeed
import com.ticketengine.dto.ValidatorTicket
import com.ticketengine.dto.WalletResponse
import com.ticketengine.dto.WalletTicket
import com.ticketengine.persistence.TicketEntryRepository
import com.ticketengine.persistence.TicketRepository
import org.springframework.beans.factory.annotation.Value
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional
import java.time.Clock
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Entrega los boletos en los formatos que consumen la Wallet (Módulo 5) y el
 * validador de puertas (Módulo 6).
 */
@Service
class WalletService(
    private val repository: TicketRepository,
    private val entries: TicketEntryRepository,
    private val crypto: TicketCryptoService,
    private val qrKeys: QrSessionKeyDeriver,
    private val clock: Clock,
    @Value("\${ticket.wallet-time-zone:America/Mexico_City}") timeZone: String
) {
    private val dateFormat = DateTimeFormatter.ofPattern("dd/MM/yyyy").withZone(ZoneId.of(timeZone))

    /** Ruta de servicio con ticket.wallet-token: no incluye la clave del QR. */
    @Transactional(readOnly = true)
    fun ticketsFor(buyerId: String): WalletResponse = wallet(buyerId, includeSession = false)

    /** Titular autenticado con su JWT de M1: incluye la SK_session de cada boleto. */
    @Transactional(readOnly = true)
    fun ticketsForOwner(buyerId: String): WalletResponse = wallet(buyerId, includeSession = true)

    @Transactional(readOnly = true)
    fun validatorFeed(limit: Int, offset: Int): ValidatorFeed {
        if (limit !in 1..MAX_FEED || offset < 0) throw TicketValidationException("Paginación inválida")
        val page = repository.page(limit, offset)
        val used = entries.byTicketIds(page.items.map { it.ticketId })
        return ValidatorFeed(
            page.items.map { it.toValidatorTicket(used[it.ticketId.toString()]) }, page.total, page.limit, page.offset,
            compactJwk()
        )
    }

    private fun wallet(buyerId: String, includeSession: Boolean): WalletResponse {
        if (!ID.matches(buyerId)) throw TicketValidationException("buyerId inválido")
        val now = clock.instant()
        val owned = repository.byBuyer(buyerId, MAX_TICKETS)
        val used = entries.byTicketIds(owned.map { it.ticketId })
        val tickets = owned.map { ticket ->
            val ticketId = ticket.ticketId.toString()
            WalletTicket(
                ticketId = ticketId,
                event = ticket.eventName,
                date = dateFormat.format(ticket.eventStartsAt),
                seat = ticket.seatId,
                // No recibimos el nombre del comprador; M5 puede resolverlo con M1 a partir de este id.
                titular = ticket.buyerId,
                // Un ingreso registrado por M6 tiene prioridad sobre el vencimiento.
                status = when {
                    used.containsKey(ticketId) -> "USADO"
                    ticket.expiresAt.isAfter(now) -> "ACTIVO"
                    else -> "VENCIDO"
                },
                signatureECDSA = ticket.token,
                skSession = if (includeSession) qrKeys.derive(ticketId) else null
            )
        }
        return WalletResponse(tickets, compactJwk())
    }

    private fun TicketResponse.toValidatorTicket(entry: TicketEntry?): ValidatorTicket {
        val id = ticketId.toString()
        return ValidatorTicket(
            ticketId = id, eventId = eventId, eventName = eventName, venue = venue, seatId = seatId,
            buyerId = buyerId, eventStartsAt = eventStartsAt, eventEndsAt = eventEndsAt, issuedAt = issuedAt,
            status = if (entry != null) "USED" else status, token = token, skSession = qrKeys.derive(id),
            usedAt = entry?.usedAt, usedGate = entry?.gateId
        )
    }

    private fun compactJwk(): Map<String, Any> {
        val jwk = crypto.publicJwk()
        return linkedMapOf(
            "kty" to jwk.getValue("kty"), "crv" to jwk.getValue("crv"), "x" to jwk.getValue("x"), "y" to jwk.getValue("y")
        )
    }

    companion object {
        private val ID = Regex(EXTERNAL_ID)
        private const val MAX_TICKETS = 200
        private const val MAX_FEED = 500
    }
}
