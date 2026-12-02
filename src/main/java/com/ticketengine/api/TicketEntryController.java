package com.ticketengine.api;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.ticketengine.application.TicketEntryService;
import com.ticketengine.config.AdminAuthenticationFilter;
import com.ticketengine.domain.TicketValidationException;
import com.ticketengine.dto.TicketEntryRequest;
import com.ticketengine.dto.TicketEntryResult;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.util.UUID;

/**
 * Ingreso en puerta reportado por el validador (Módulo 6). Requiere el Bearer
 * ticket.validator-token; la autenticación ocurre en {@link AdminAuthenticationFilter}.
 */
@RestController
public class TicketEntryController {
    private final TicketEntryService entries;
    private final ObjectMapper json;

    public TicketEntryController(TicketEntryService entries, ObjectMapper json) {
        this.entries = entries;
        this.json = json;
    }

    /** 201 ingreso registrado, 200 mismo ingreso repetido, 404 boleto inexistente, 409 otro ingreso. */
    @PostMapping(value = AdminAuthenticationFilter.VALIDATOR_PATH + "/{ticketId}/entries",
            consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<TicketEntryResult> record(@PathVariable UUID ticketId, @RequestBody byte[] rawBody) {
        TicketEntryRequest request;
        try {
            request = json.readValue(rawBody, TicketEntryRequest.class);
        } catch (IOException ex) {
            throw new TicketValidationException("JSON de ingreso inválido");
        }
        if (request == null) throw new TicketValidationException("Ingreso requerido");
        TicketEntryResult result = entries.record(ticketId, request);
        return ResponseEntity.status(result.getReplayed() ? HttpStatus.OK : HttpStatus.CREATED).body(result);
    }
}
