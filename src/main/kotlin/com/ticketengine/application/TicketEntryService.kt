package com.ticketengine.application

import com.ticketengine.domain.TicketConflictException
import com.ticketengine.domain.TicketNotFoundException
import com.ticketengine.domain.TicketValidationException
import com.ticketengine.dto.TicketEntry
import com.ticketengine.dto.TicketEntryRequest
import com.ticketengine.dto.TicketEntryResult
import com.ticketengine.persistence.TicketEntryRepository
import com.ticketengine.persistence.TicketRepository
import jakarta.validation.Validator
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Isolation
import org.springframework.transaction.annotation.Transactional
import java.time.Clock
import java.time.temporal.ChronoUnit
import java.util.UUID

/**
 * Registra el ingreso en puerta que reporta el validador (Módulo 6). Un boleto tiene a lo sumo
 * un ingreso; el mismo reporte repetido es idempotente y uno distinto es conflicto.
 */
@Service
class TicketEntryService(
    private val tickets: TicketRepository,
    private val entries: TicketEntryRepository,
    private val validator: Validator,
    private val clock: Clock
) {
    @Transactional(isolation = Isolation.READ_COMMITTED)
    fun record(ticketId: UUID, raw: TicketEntryRequest): TicketEntryResult {
        if (validator.validate(raw).isNotEmpty()) throw TicketValidationException("Ingreso inválido")
        val usedAt = raw.usedAt.truncatedTo(ChronoUnit.MILLIS)
        // Misma precisión que se devuelve al repetir el reporte (PostgreSQL guarda microsegundos).
        val now = clock.instant().truncatedTo(ChronoUnit.MILLIS)
        if (usedAt.epochSecond < 0 || usedAt.isAfter(now.plusSeconds(MAX_SKEW_SECONDS))) {
            throw TicketValidationException("usedAt no puede estar en el futuro")
        }
        val ticket = tickets.byId(ticketId) ?: throw TicketNotFoundException()
        if (usedAt.isBefore(ticket.issuedAt.minusSeconds(MAX_SKEW_SECONDS))) {
            throw TicketValidationException("usedAt anterior a la emisión del boleto")
        }
        if (entries.insert(ticketId, raw.gateId, raw.scannerId, usedAt, now)) {
            return TicketEntryResult(ticketId.toString(), raw.gateId, raw.scannerId, usedAt, now, replayed = false)
        }
        val existing = entries.byTicketId(ticketId) ?: throw IllegalStateException("Ingreso no encontrado tras conflicto")
        if (existing.gateId != raw.gateId || existing.scannerId != raw.scannerId || existing.usedAt != usedAt) {
            throw TicketConflictException("ENTRY_CONFLICT", "El boleto ya registró un ingreso diferente")
        }
        return existing.toResult(replayed = true)
    }

    private fun TicketEntry.toResult(replayed: Boolean) =
        TicketEntryResult(ticketId, gateId, scannerId, usedAt, recordedAt, replayed)

    companion object {
        private const val MAX_SKEW_SECONDS = 300L
    }
}
