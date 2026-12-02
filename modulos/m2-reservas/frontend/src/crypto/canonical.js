/**
 * JSON canónico compatible byte a byte con `boletos_common.canonical.canonical_json` (CONTRATOS §0):
 *
 *     json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
 *
 * Por qué importa: las firmas HMAC del mapa (RF-46) se calculan sobre estos bytes exactos. Si el
 * navegador serializara distinto (orden de llaves, espacios, formato de números) la verificación
 * fallaría aunque el mensaje fuera legítimo.
 *
 * Diferencias Python ↔ JavaScript que se cubren aquí:
 *  - Orden de llaves: Python ordena por punto de código; `Array.prototype.sort` compara unidades
 *    UTF-16. Se ordena por punto de código para coincidir incluso fuera del BMP.
 *  - Números: Python escribe floats con `repr` (`1.0`, `1e-05`, `1e+16`) y JS con otro formato
 *    (`1`, `0.00001`, `10000000000000000`), y `JSON.parse` pierde la diferencia entre `1` y `1.0`.
 *    Para mensajes recibidos del servidor se usa `parseJsonRaw`, que conserva el lexema de cada
 *    número: los enteros se re-emiten tal cual y los floats con `pythonFloatRepr`, reproduciendo
 *    exactamente los bytes que firmó el servidor.
 *  - Cadenas: con `ensure_ascii=False` Python solo escapa `"`, `\`, y caracteres de control
 *    (< 0x20) — exactamente lo mismo que `JSON.stringify` (ambos con `\u00xx` en minúsculas).
 */

import { utf8 } from './encoding.js';

/** Número conservado con su texto original (p. ej. "1700000000.25"). */
export class RawNumber {
  constructor(raw) {
    this.raw = raw;
  }
  valueOf() {
    return Number(this.raw);
  }
  toJSON() {
    return Number(this.raw);
  }
}

function compareCodePoints(a, b) {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next();
    const y = bi.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const cx = x.value.codePointAt(0);
    const cy = y.value.codePointAt(0);
    if (cx !== cy) return cx - cy;
  }
}

/**
 * Reproduce `repr(float)` de Python para un número JS no entero.
 * Ambos lenguajes usan el dígito más corto que redondea al mismo double; solo cambia el formato:
 * Python usa notación científica si el exponente decimal es < -4 o ≥ 16.
 */
export function pythonFloatRepr(n) {
  if (!Number.isFinite(n)) throw new TypeError('JSON no admite NaN/Infinity');
  if (Object.is(n, -0)) return '-0.0';
  const [mant, expStr] = n.toExponential().split('e');
  const exp = Number(expStr);
  const neg = mant.startsWith('-');
  const digits = mant.replace('-', '').replace('.', '');
  let out;
  if (exp < -4 || exp >= 16) {
    const frac = digits.slice(1);
    const e = Math.abs(exp).toString().padStart(2, '0');
    out = `${digits[0]}${frac ? `.${frac}` : ''}e${exp < 0 ? '-' : '+'}${e}`;
  } else if (exp < 0) {
    out = `0.${'0'.repeat(-exp - 1)}${digits}`;
  } else if (digits.length <= exp + 1) {
    out = `${digits}${'0'.repeat(exp + 1 - digits.length)}.0`;
  } else {
    out = `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
  }
  return neg ? `-${out}` : out;
}

function serializeNumber(n) {
  if (n instanceof RawNumber) {
    // Enteros: se conserva el lexema (precisión arbitraria, como `int` de Python).
    // Floats: se re-emiten como `repr(float)`, que es lo que firmó el servidor aunque el transporte
    // los hubiera escrito de otra forma (p. ej. "1e16" → "1e+16").
    return /[.eE]/.test(n.raw) ? pythonFloatRepr(Number(n.raw)) : n.raw;
  }
  if (Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return String(n);
  return pythonFloatRepr(n);
}

function serialize(value) {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'number' || value instanceof RawNumber) return serializeNumber(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return `[${value.map(serialize).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort(compareCodePoints);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${serialize(value[k])}`).join(',')}}`;
  }
  throw new TypeError(`Tipo no serializable en JSON canónico: ${typeof value}`);
}

/** JSON canónico como texto. */
export function canonicalJson(value) {
  return serialize(value);
}

/** JSON canónico como bytes UTF-8 (lo que se firma / hashea). */
export function canonicalBytes(value) {
  return utf8(serialize(value));
}

/**
 * Parser JSON estricto que conserva los números como `RawNumber` para poder reconstruir los bytes
 * canónicos que firmó el servidor. Las cadenas se decodifican normalmente (los escapes `\uXXXX`
 * del transporte se convierten al carácter real, igual que `json.loads`).
 */
export function parseJsonRaw(text) {
  let i = 0;
  const ws = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i])) i++;
  };
  const fail = (msg) => {
    throw new SyntaxError(`JSON inválido en posición ${i}: ${msg}`);
  };
  const parseString = () => {
    const start = i;
    i++; // comilla de apertura
    for (;;) {
      if (i >= text.length) fail('cadena sin cerrar');
      const c = text[i];
      if (c === '"') break;
      if (c === '\\') i += text[i + 1] === 'u' ? 6 : 2;
      else if (c < ' ') fail('carácter de control en cadena');
      else i++;
    }
    i++;
    return JSON.parse(text.slice(start, i));
  };
  const parseNumber = () => {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) fail('número inválido');
    i += m[0].length;
    return new RawNumber(m[0]);
  };
  const parseValue = () => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj = {};
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('se esperaba llave');
        const k = parseString();
        ws();
        if (text[i] !== ':') fail("se esperaba ':'");
        i++;
        Object.defineProperty(obj, k, { value: parseValue(), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === '}') {
          i++;
          return obj;
        } else fail("se esperaba ',' o '}'");
      }
    }
    if (c === '[') {
      i++;
      const arr = [];
      ws();
      if (text[i] === ']') {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        ws();
        if (text[i] === ',') i++;
        else if (text[i] === ']') {
          i++;
          return arr;
        } else fail("se esperaba ',' o ']'");
      }
    }
    if (c === '"') return parseString();
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    for (const [lit, v] of [['true', true], ['false', false], ['null', null]]) {
      if (text.startsWith(lit, i)) {
        i += lit.length;
        return v;
      }
    }
    return fail('valor inesperado');
  };
  const value = parseValue();
  ws();
  if (i !== text.length) fail('texto sobrante');
  return value;
}

/** Convierte `RawNumber` → number para usar el objeto normalmente en la app. */
export function toPlain(value) {
  if (value instanceof RawNumber) return Number(value.raw);
  if (Array.isArray(value)) return value.map(toPlain);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = toPlain(value[k]);
    return out;
  }
  return value;
}
