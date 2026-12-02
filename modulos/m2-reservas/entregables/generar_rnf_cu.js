// Genera entregables/modulo-2/RNF-CU-Modulo-2.docx (sombreado amarillo muy claro = Módulo 2).
// Uso: node entregables/generar_rnf_cu.js
const fs = require("fs");
const path = require("path");
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, ShadingType,
  BorderStyle, AlignmentType, HeadingLevel, LevelFormat,
} = require("docx");

const AMARILLO = "FFF8D6"; // amarillo muy claro (color asignado al Módulo 2)
const ENC = "F6E9A8";      // encabezados de tabla, un tono más
const ANCHO = 9638;        // A4 con márgenes de 2 cm (DXA)
const borde = { style: BorderStyle.SINGLE, size: 4, color: "C9BE8A" };
const bordes = { top: borde, bottom: borde, left: borde, right: borde };

const p = (text, opts = {}) => new Paragraph({ spacing: { after: 60 }, ...opts.par,
  children: [new TextRun({ text, bold: !!opts.bold, size: opts.size || 21, font: "Arial" })] });

function celda(contenido, ancho, fill = AMARILLO) {
  const hijos = Array.isArray(contenido) ? contenido : [p(contenido)];
  return new TableCell({ width: { size: ancho, type: WidthType.DXA }, borders: bordes,
    shading: { type: ShadingType.CLEAR, color: "auto", fill }, margins: { top: 60, bottom: 60, left: 100, right: 100 },
    children: hijos });
}

function lista(items, ref) {
  return items.map((t) => new Paragraph({ numbering: { reference: ref, level: 0 }, spacing: { after: 40 },
    children: [new TextRun({ text: t, size: 21, font: "Arial" })] }));
}

// ---------------------------------------------------------------- RNF
const RNF = [
  ["RNF-M2-01", "Concurrencia", "Un asiento nunca puede quedar apartado ni vendido a dos compradores, aunque lleguen solicitudes simultáneas. El apartado es atómico y de todo o nada (script Lua sobre Redis SET NX EX).", "Prueba con 40 hilos concurrentes sobre los mismos asientos: exactamente un ganador por asiento."],
  ["RNF-M2-02", "Rendimiento", "Apartar asientos responde en menos de 300 ms (p95) con 50 compradores simultáneos. Un cambio de estado llega a los mapas abiertos en menos de 1 s; una expiración, en menos de 5 s.", "Prueba de carga con 50 clientes y medición del tiempo de llegada por WebSocket."],
  ["RNF-M2-03", "Integridad en tránsito", "Toda carga del mapa (REST y WebSocket) viaja firmada con HMAC-SHA256. La interfaz descarta cualquier mensaje cuya firma no verifique antes de pintarlo.", "Prueba que altera un mensaje y comprueba que se rechaza."],
  ["RNF-M2-04", "Protección de llaves", "LOCK_HMAC_KEY y MAP_HMAC_KEY tienen al menos 256 bits, viven solo en Azure Key Vault o variables de entorno y nunca aparecen en el código, los registros ni las respuestas. La rotación está documentada.", "Revisión de código, gitleaks y Bandit en el pipeline de CI."],
  ["RNF-M2-05", "Comparación segura", "Toda verificación de MAC usa comparación en tiempo constante (hmac.compare_digest).", "Revisión de código."],
  ["RNF-M2-06", "Consistencia", "Un asiento VENDIDO es definitivo: un trigger de PostgreSQL impide regresarlo a otro estado o borrarlo. Los apartados vencidos regresan a DISPONIBLE automáticamente.", "Prueba que intenta revertir un VENDIDO con SQL directo."],
  ["RNF-M2-07", "Tolerancia a fallos", "Si Redis no está disponible, apartar responde 503 sin dejar asientos en estado inconsistente; la cartelera se sigue pudiendo consultar.", "Prueba con Redis apagado."],
  ["RNF-M2-08", "Uso justo", "Máximo 6 asientos apartados por comprador y evento, y máximo 30 intentos de apartado por minuto por comprador (después responde 429).", "Pruebas de límite."],
  ["RNF-M2-09", "Usabilidad y accesibilidad", "El mapa funciona en teléfonos desde 360 px de ancho, se puede operar con teclado y los estados se distinguen sin depender solo del color.", "Revisión en escritorio y teléfono."],
  ["RNF-M2-10", "Escalabilidad", "Varias réplicas del servicio mantienen sincronizados los mapas abiertos mediante Redis pub/sub.", "Prueba con dos réplicas compartiendo BD y Redis."],
  ["RNF-M2-11", "Trazabilidad", "Cada asiento conserva un número de versión creciente, el identificador del apartado (lock_jti) y, si se vendió, el ticket_id.", "Consulta a la base de datos tras una compra."],
  ["RNF-M2-12", "Control de acceso", "Administrar eventos requiere rol admin (JWT ES256 emitido por M1). Las rutas internas exigen X-Internal-Key y el gateway no las expone.", "Pruebas de rol y de rutas internas."],
  ["RNF-M2-13", "Calidad", "Los RF-41 a RF-48 tienen pruebas automatizadas que corren en cada push.", "86 pruebas del módulo en GitHub Actions."],
];

// ---------------------------------------------------------------- CU
const CU = [
  { id: "CU-M2-01", nombre: "Administrar evento", actores: "Administrador", rf: "RF-41",
    desc: "El administrador crea un evento del auditorio con su fecha, horario, zonas y precios; lo edita, lo publica o lo cancela.",
    pre: ["El administrador inició sesión con rol admin."],
    flujo: ["El administrador abre Administración y elige Nuevo evento.", "Captura nombre, descripción, fecha, hora de inicio y fin, y cada zona con su precio, filas y asientos por fila.", "El sistema valida los datos, crea el evento como BORRADOR y genera sus asientos en estado DISPONIBLE.", "El administrador revisa el evento y lo publica.", "El sistema cambia el evento a PUBLICADO y lo muestra en la cartelera."],
    alt: ["3a. Datos inválidos (hora de fin antes del inicio, precio en cero): el sistema indica el campo y no crea nada.", "4a. El administrador edita nombre, descripción, fecha u horario de un evento existente.", "4b. El administrador cancela el evento: deja de aparecer en la cartelera."],
    post: ["El evento y sus asientos quedan guardados; si se publicó, es visible para los compradores."] },
  { id: "CU-M2-02", nombre: "Consultar cartelera", actores: "Visitante, Comprador", rf: "RF-42",
    desc: "Cualquier persona consulta las funciones publicadas y su disponibilidad.",
    pre: ["Existe al menos un evento PUBLICADO."],
    flujo: ["El usuario entra a la cartelera.", "El sistema lista los eventos publicados con fecha, horario, precio desde y lugares disponibles.", "El usuario elige una función para ver su mapa."],
    alt: ["2a. No hay eventos publicados: el sistema lo indica."],
    post: ["Ninguna; es solo consulta."] },
  { id: "CU-M2-03", nombre: "Ver mapa del auditorio en tiempo real", actores: "Comprador", rf: "RF-43, RF-46, RF-47",
    desc: "El comprador ve las secciones, filas y asientos con su estado, que se actualiza en vivo.",
    pre: ["El evento está publicado."],
    flujo: ["El comprador abre el evento.", "El sistema abre un WebSocket, entrega una llave derivada con HKDF solo para esa conexión y envía el estado completo del mapa firmado con HMAC.", "La interfaz verifica la firma y pinta los asientos por zona y fila.", "Cuando otro comprador aparta, compra o libera un asiento, el sistema envía la actualización firmada; la interfaz la verifica y la aplica."],
    alt: ["3a. La firma no verifica: la interfaz descarta el mensaje y no cambia el mapa.", "2a. Se pierde la conexión: la interfaz se reconecta y pide de nuevo el estado completo."],
    post: ["El comprador ve el estado actual de cada asiento."] },
  { id: "CU-M2-04", nombre: "Apartar asientos", actores: "Comprador", rf: "RF-44, RF-45",
    desc: "El comprador aparta de 1 a 6 asientos por un tiempo limitado para poder pagarlos.",
    pre: ["El comprador inició sesión.", "Los asientos elegidos están DISPONIBLES."],
    flujo: ["El comprador selecciona los asientos y elige Apartar.", "El sistema los aparta todos a la vez en Redis con expiración de N minutos.", "El sistema marca los asientos como BLOQUEADOS y avisa a los mapas abiertos.", "El sistema entrega un comprobante de apartado (lock_token) firmado con HMAC-SHA256 que liga evento, asientos, comprador y expiración.", "La interfaz muestra el tiempo restante y el botón para pagar."],
    alt: ["2a. Algún asiento ya fue apartado por otra persona: no se aparta ninguno y el sistema responde que el asiento está ocupado (409).", "2b. El comprador excede 6 asientos o 30 intentos por minuto: el sistema rechaza la solicitud (429).", "2c. Redis no está disponible: el sistema responde 503 y no aparta nada."],
    post: ["Los asientos quedan BLOQUEADOS a nombre del comprador hasta que pague, los libere o expire el tiempo."] },
  { id: "CU-M2-05", nombre: "Liberar asientos apartados", actores: "Comprador", rf: "RF-48",
    desc: "El comprador desiste y devuelve los asientos que apartó.",
    pre: ["El comprador tiene un apartado vigente."],
    flujo: ["El comprador elige Liberar asientos.", "El sistema verifica que el comprobante sea suyo y siga vigente.", "El sistema regresa los asientos a DISPONIBLE y avisa a los mapas abiertos."],
    alt: ["2a. El comprobante no es del comprador o está alterado: el sistema lo rechaza."],
    post: ["Los asientos quedan DISPONIBLES."] },
  { id: "CU-M2-06", nombre: "Liberar asientos por expiración o pago fallido", actores: "Sistema (temporizador), Módulo 3 Pagos", rf: "RF-48, RF-33",
    desc: "Los asientos apartados regresan a DISPONIBLE si vence el tiempo o si el pago se rechaza.",
    pre: ["Hay asientos BLOQUEADOS."],
    flujo: ["Cada 3 segundos el sistema revisa los asientos BLOQUEADOS cuyo apartado ya no existe en Redis.", "El sistema los regresa a DISPONIBLE y avisa a los mapas abiertos."],
    alt: ["1a. El Módulo 3 notifica un pago rechazado con el comprobante del apartado: el sistema libera solo esos asientos de ese comprador."],
    post: ["Los asientos quedan DISPONIBLES; un asiento VENDIDO nunca se libera."] },
  { id: "CU-M2-07", nombre: "Verificar comprobante de apartado", actores: "Módulo 3 Pagos, Módulo 4 Emisión", rf: "RF-45",
    desc: "Otro módulo confirma que un comprobante es auténtico, sigue vigente y obtiene los precios oficiales.",
    pre: ["La llamada incluye la llave interna de servicio."],
    flujo: ["El módulo envía el lock_token.", "El sistema verifica la firma HMAC en tiempo constante, la expiración y que el apartado siga activo en Redis.", "El sistema responde si es válido, los asientos con sus precios y el total."],
    alt: ["2a. Firma inválida o vencida: responde valid=false con el motivo."],
    post: ["Ninguna; es solo verificación. M3 calcula el total con estos precios."] },
  { id: "CU-M2-08", nombre: "Confirmar venta de asiento", actores: "Módulo 4 Emisión", rf: "RF-48",
    desc: "Tras emitir el boleto, el emisor marca el asiento como vendido de forma definitiva.",
    pre: ["El pago se confirmó y el boleto se emitió."],
    flujo: ["El Módulo 4 envía evento, asiento, ticket_id y comprobante.", "El sistema marca el asiento VENDIDO, guarda el ticket_id y elimina el apartado en Redis.", "El sistema avisa a los mapas abiertos."],
    alt: ["1a. La solicitud se repite: el sistema responde igual sin cambiar nada (idempotente)."],
    post: ["El asiento queda VENDIDO de forma permanente."] },
  { id: "CU-M2-09", nombre: "Consultar capacidad del evento", actores: "Módulo 6 Acceso", rf: "RF-40",
    desc: "El módulo de acceso obtiene la capacidad y los boletos vendidos para el tablero de aforo.",
    pre: ["La llamada incluye la llave interna de servicio."],
    flujo: ["El Módulo 6 pide la capacidad del evento.", "El sistema responde nombre, capacidad total y asientos vendidos."],
    alt: ["1a. El evento no existe: responde 404."],
    post: ["Ninguna."] },
];

const numbering = { config: [] };
let n = 0;
const nuevoRef = (fmt) => {
  const ref = `l${n++}`;
  numbering.config.push({ reference: ref, levels: [{ level: 0, format: fmt, text: fmt === LevelFormat.DECIMAL ? "%1." : "•",
    alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 360, hanging: 260 } } } }] });
  return ref;
};

const hijos = [
  new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun("Módulo 2: Cartelera, asientos y bloqueo")] }),
  p("Requerimientos no funcionales y casos de uso. Sombreado en amarillo claro, el color asignado al Módulo 2 en el documento de requerimientos del proyecto."),
  new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("Requerimientos no funcionales")] }),
];

const colR = [1300, 1700, 4138, 2500];
hijos.push(new Table({ width: { size: ANCHO, type: WidthType.DXA }, columnWidths: colR,
  rows: [new TableRow({ tableHeader: true, children: ["ID", "Categoría", "Requerimiento", "Cómo se verifica"].map((t, i) => celda([p(t, { bold: true })], colR[i], ENC)) }),
    ...RNF.map((r) => new TableRow({ children: r.map((t, i) => celda(t, colR[i])) }))] }));

hijos.push(new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun("Casos de uso")] }));
const colC = [2300, 7338];
for (const c of CU) {
  hijos.push(new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun(`${c.id} ${c.nombre}`)] }));
  const fila = (k, v) => new TableRow({ cantSplit: true, children: [celda([p(k, { bold: true })], colC[0], ENC), celda(v, colC[1])] });
  hijos.push(new Table({ width: { size: ANCHO, type: WidthType.DXA }, columnWidths: colC, rows: [
    fila("Actores", c.actores), fila("Requerimientos", c.rf), fila("Descripción", c.desc),
    fila("Precondiciones", lista(c.pre, nuevoRef(LevelFormat.BULLET))),
    fila("Flujo principal", lista(c.flujo, nuevoRef(LevelFormat.DECIMAL))),
    fila("Flujos alternos", lista(c.alt, nuevoRef(LevelFormat.BULLET))),
    fila("Postcondiciones", lista(c.post, nuevoRef(LevelFormat.BULLET))),
  ] }));
  hijos.push(new Paragraph({ spacing: { after: 120 }, children: [] }));
}

const doc = new Document({
  styles: { default: { document: { run: { font: "Arial", size: 21 } } },
    paragraphStyles: [
      { id: "Title", name: "Title", basedOn: "Normal", run: { font: "Arial", size: 36, bold: true }, paragraph: { spacing: { before: 0, after: 160 }, keepNext: true } },
      { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: "Arial", size: 28, bold: true }, paragraph: { spacing: { before: 280, after: 120 }, keepNext: true, outlineLevel: 0 } },
      { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: "Arial", size: 23, bold: true }, paragraph: { spacing: { before: 200, after: 80 }, keepNext: true, outlineLevel: 1 } },
    ] },
  numbering,
  sections: [{ properties: { page: { margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 } } }, children: hijos }],
});

const out = path.join(__dirname, "modulo-2", "RNF-CU-Modulo-2.docx");
fs.mkdirSync(path.dirname(out), { recursive: true });
Packer.toBuffer(doc).then((b) => { fs.writeFileSync(out, b); console.log("ok", out); });
