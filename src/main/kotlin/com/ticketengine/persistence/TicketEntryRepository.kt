package com.ticketengine.persistence

import com.ticketengine.dto.TicketEntry
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.core.RowMapper
import org.springframework.stereotype.Repository
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.util.UUID

/** Ingresos en puerta reportados por el Módulo 6. Solo SELECT/INSERT; la tabla es inmutable. */
@Repository
class TicketEntryRepository(private val jdbc: JdbcTemplate) {
    private val mapper = RowMapper { rs, _ ->
        TicketEntry(
            rs.getObject("ticket_id", UUID::class.java).toString(), rs.getString("gate_id"), rs.getString("scanner_id"),
            rs.getObject("used_at", OffsetDateTime::class.java).toInstant(),
            rs.getObject("recorded_at", OffsetDateTime::class.java).toInstant()
        )
    }

    fun byTicketId(ticketId: UUID): TicketEntry? =
        jdbc.query("SELECT * FROM ticket_entries WHERE ticket_id = ?", mapper, ticketId).firstOrNull()

    /** Ingresos de varios boletos en una sola consulta, indexados por ticketId. */
    fun byTicketIds(ticketIds: Collection<UUID>): Map<String, TicketEntry> {
        if (ticketIds.isEmpty()) return emptyMap()
        return jdbc.query<TicketEntry>({ connection ->
            connection.prepareStatement("SELECT * FROM ticket_entries WHERE ticket_id = ANY(?)").apply {
                setArray(1, connection.createArrayOf("uuid", ticketIds.toTypedArray()))
            }
        }, mapper).associateBy { it.ticketId }
    }

    /** false si el boleto ya tenía un ingreso (la llave primaria serializa escaneos simultáneos). */
    fun insert(ticketId: UUID, gateId: String, scannerId: String, usedAt: Instant, recordedAt: Instant): Boolean =
        jdbc.update(
            """INSERT INTO ticket_entries (ticket_id,gate_id,scanner_id,used_at,recorded_at)
                VALUES (?,?,?,?,?) ON CONFLICT (ticket_id) DO NOTHING""".trimIndent(),
            ticketId, gateId, scannerId, usedAt.atOffset(ZoneOffset.UTC), recordedAt.atOffset(ZoneOffset.UTC)
        ) == 1
}
