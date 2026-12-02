--
-- PostgreSQL database dump
--


-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: asiento_vendido_inmutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.asiento_vendido_inmutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.estado = 'VENDIDO' THEN
          RAISE EXCEPTION USING MESSAGE = 'Un asiento VENDIDO no puede borrarse', ERRCODE = 'check_violation';
        END IF;
        RETURN OLD;
      END IF;
      IF OLD.estado = 'VENDIDO' AND (NEW.estado IS DISTINCT FROM OLD.estado
                                     OR NEW.ticket_id IS DISTINCT FROM OLD.ticket_id) THEN
        RAISE EXCEPTION USING MESSAGE = 'Un asiento VENDIDO es definitivo', ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END
    $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: asiento; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.asiento (
    id uuid NOT NULL,
    evento_id uuid NOT NULL,
    zona_id uuid NOT NULL,
    fila character varying(2) NOT NULL,
    numero integer NOT NULL,
    estado character varying(10) NOT NULL,
    version integer NOT NULL,
    bloqueado_por character varying(64),
    lock_jti uuid,
    ticket_id uuid,
    CONSTRAINT ck_asiento_bloqueado_dueno CHECK ((((estado)::text <> 'BLOQUEADO'::text) OR ((bloqueado_por IS NOT NULL) AND (lock_jti IS NOT NULL)))),
    CONSTRAINT ck_asiento_estado CHECK (((estado)::text = ANY ((ARRAY['DISPONIBLE'::character varying, 'BLOQUEADO'::character varying, 'VENDIDO'::character varying])::text[]))),
    CONSTRAINT ck_asiento_numero CHECK ((numero > 0)),
    CONSTRAINT ck_asiento_vendido_ticket CHECK ((((estado)::text <> 'VENDIDO'::text) OR (ticket_id IS NOT NULL))),
    CONSTRAINT ck_asiento_version CHECK ((version >= 0))
);


--
-- Name: evento; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.evento (
    id uuid NOT NULL,
    nombre character varying(120) NOT NULL,
    descripcion text NOT NULL,
    fecha date NOT NULL,
    hora_inicio time without time zone NOT NULL,
    hora_fin time without time zone NOT NULL,
    estado character varying(12) NOT NULL,
    imagen_url character varying(500),
    creado_en timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ck_evento_estado CHECK (((estado)::text = ANY ((ARRAY['BORRADOR'::character varying, 'PUBLICADO'::character varying, 'CANCELADO'::character varying])::text[]))),
    CONSTRAINT ck_evento_horas CHECK ((hora_fin > hora_inicio))
);


--
-- Name: zona; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.zona (
    id uuid NOT NULL,
    evento_id uuid NOT NULL,
    nombre character varying(60) NOT NULL,
    precio_centavos integer NOT NULL,
    color character varying(7) NOT NULL,
    CONSTRAINT ck_zona_color CHECK (((color)::text ~ '^#[0-9A-F]{6}$'::text)),
    CONSTRAINT ck_zona_precio CHECK ((precio_centavos > 0))
);


--
-- Name: asiento asiento_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.asiento
    ADD CONSTRAINT asiento_pkey PRIMARY KEY (id);


--
-- Name: asiento asiento_ticket_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.asiento
    ADD CONSTRAINT asiento_ticket_id_key UNIQUE (ticket_id);


--
-- Name: evento evento_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.evento
    ADD CONSTRAINT evento_pkey PRIMARY KEY (id);


--
-- Name: asiento uq_asiento_evento_fila_numero; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.asiento
    ADD CONSTRAINT uq_asiento_evento_fila_numero UNIQUE (evento_id, fila, numero);


--
-- Name: zona uq_zona_evento_nombre; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.zona
    ADD CONSTRAINT uq_zona_evento_nombre UNIQUE (evento_id, nombre);


--
-- Name: zona uq_zona_id_evento; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.zona
    ADD CONSTRAINT uq_zona_id_evento UNIQUE (id, evento_id);


--
-- Name: zona zona_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.zona
    ADD CONSTRAINT zona_pkey PRIMARY KEY (id);


--
-- Name: ix_asiento_bloqueados; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_asiento_bloqueados ON public.asiento USING btree (evento_id) WHERE ((estado)::text = 'BLOQUEADO'::text);


--
-- Name: ix_asiento_evento_estado; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_asiento_evento_estado ON public.asiento USING btree (evento_id, estado);


--
-- Name: ix_zona_evento_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_zona_evento_id ON public.zona USING btree (evento_id);


--
-- Name: asiento trg_asiento_vendido_inmutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_asiento_vendido_inmutable BEFORE DELETE OR UPDATE ON public.asiento FOR EACH ROW EXECUTE FUNCTION public.asiento_vendido_inmutable();


--
-- Name: asiento asiento_evento_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.asiento
    ADD CONSTRAINT asiento_evento_id_fkey FOREIGN KEY (evento_id) REFERENCES public.evento(id);


--
-- Name: asiento fk_asiento_zona_evento; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.asiento
    ADD CONSTRAINT fk_asiento_zona_evento FOREIGN KEY (zona_id, evento_id) REFERENCES public.zona(id, evento_id);


--
-- Name: zona zona_evento_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.zona
    ADD CONSTRAINT zona_evento_id_fkey FOREIGN KEY (evento_id) REFERENCES public.evento(id);


--
-- PostgreSQL database dump complete
--


