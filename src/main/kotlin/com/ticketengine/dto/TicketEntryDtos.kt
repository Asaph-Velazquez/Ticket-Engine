package com.ticketengine.dto

import jakarta.validation.constraints.Pattern
import java.time.Instant

/**
 * Ingreso en puerta que reporta el validador (Módulo 6):
 * `POST /api/validator/tickets/{ticketId}/entries`.
 */
data class TicketEntryRequest(
    @field:Pattern(regexp = EXTERNAL_ID) val gateId: String,
    @field:Pattern(regexp = EXTERNAL_ID) val scannerId: String,
    val usedAt: Instant
)

/** Ingreso registrado (inmutable). `usedAt` se guarda con precisión de milisegundos. */
data class TicketEntry(
    val ticketId: String,
    val gateId: String,
    val scannerId: String,
    val usedAt: Instant,
    val recordedAt: Instant
)

/** 201 con replayed=false si este mensaje registró el ingreso; 200 con replayed=true si ya existía igual. */
data class TicketEntryResult(
    val ticketId: String,
    val gateId: String,
    val scannerId: String,
    val usedAt: Instant,
    val recordedAt: Instant,
    val replayed: Boolean
)
