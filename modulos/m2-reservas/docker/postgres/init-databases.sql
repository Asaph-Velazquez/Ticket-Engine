-- Se ejecuta UNA vez, cuando el volumen de PostgreSQL de docker compose está vacío.
-- Una base de datos por microservicio (CONTRATOS §0). Los servicios crean sus tablas al arrancar.
CREATE DATABASE identity;
CREATE DATABASE catalog;
CREATE DATABASE payments;
CREATE DATABASE issuance;
CREATE DATABASE wallet;
CREATE DATABASE access;
