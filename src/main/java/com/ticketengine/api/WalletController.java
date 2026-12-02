package com.ticketengine.api;

import com.ticketengine.application.WalletService;
import com.ticketengine.config.AdminAuthenticationFilter;
import com.ticketengine.dto.ValidatorFeed;
import com.ticketengine.dto.WalletResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Consultas de la Wallet (Módulo 5) y del validador de puertas (Módulo 6).
 * La autenticación ocurre en {@link AdminAuthenticationFilter}.
 */
@RestController
public class WalletController {
    private final WalletService wallet;

    public WalletController(WalletService wallet) {
        this.wallet = wallet;
    }

    /** Titular autenticado con su access token de M1; el buyerId sale del sub verificado. */
    @GetMapping(AdminAuthenticationFilter.WALLET_ME_PATH)
    public WalletResponse myTickets(@RequestAttribute(AdminAuthenticationFilter.BUYER_ATTRIBUTE) String buyerId) {
        return wallet.ticketsForOwner(buyerId);
    }

    /** Ruta de servicio; requiere el Bearer ticket.wallet-token. */
    @GetMapping("/api/wallet/{buyerId}/tickets")
    public WalletResponse tickets(@PathVariable String buyerId) {
        return wallet.ticketsFor(buyerId);
    }

    /** Padrón de boletos para el Módulo 6; requiere el Bearer ticket.validator-token. */
    @GetMapping(AdminAuthenticationFilter.VALIDATOR_PATH)
    public ValidatorFeed validatorTickets(@RequestParam(defaultValue = "500") int limit,
                                          @RequestParam(defaultValue = "0") int offset) {
        return wallet.validatorFeed(limit, offset);
    }
}
