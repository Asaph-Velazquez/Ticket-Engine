-- Ingreso en puerta reportado por el validador (Módulo 6).
-- Un boleto tiene a lo sumo un ingreso: es evidencia de consumo, inmutable como el boleto.
-- La tabla tickets no cambia; el estado USADO se calcula uniendo ambas tablas.

CREATE TABLE ticket_entries (
    ticket_id uuid PRIMARY KEY REFERENCES tickets (ticket_id),
    gate_id varchar(64) NOT NULL CHECK (gate_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
    scanner_id varchar(64) NOT NULL CHECK (scanner_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$'),
    used_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL,
    -- usedAt lo informa M6 con su reloj: se admite hasta 300 s de desfase hacia el futuro.
    CONSTRAINT ticket_entries_dates CHECK (used_at <= recorded_at + interval '300 seconds')
);

CREATE TRIGGER ticket_entries_no_update_delete BEFORE UPDATE OR DELETE ON ticket_entries
FOR EACH ROW EXECUTE FUNCTION reject_ticket_mutation();
CREATE TRIGGER ticket_entries_no_truncate BEFORE TRUNCATE ON ticket_entries
FOR EACH STATEMENT EXECUTE FUNCTION reject_ticket_mutation();

REVOKE ALL ON TABLE ticket_entries FROM PUBLIC, :"app_role";
GRANT SELECT, INSERT ON TABLE ticket_entries TO :"app_role";
