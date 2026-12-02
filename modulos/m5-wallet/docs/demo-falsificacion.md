# Demostración: boleto falsificado y verificación ECDSA

Muestra que si se modifica un dato firmado del boleto (por ejemplo, el asiento) y se conserva
su firma original, la verificación ECDSA falla y la wallet **no genera el QR**.

---

## 1. Qué se modificó

### Integración de ramas (rama local `demo-falsificacion`)
Se partió de `origin/integrar-front` y se fusionaron `origin/back`, `origin/front` y `origin/apiRest`.

| Conflicto | Cómo se resolvió |
|---|---|
| `index.html` (con `front`) | Se conservó la app integrada (`app.js` como módulo) y se agregó el registro del service worker. Se quitó la carga de `qr-dinamico.js` como script clásico (ya lo importa `app.js`). |
| `package.json` (con `front`) | `front` borraba un archivo vacío; se conservó el de `back`, que tiene los scripts de prueba. |
| `docs/api.md` (con `apiRest`) | Se usó el contrato OpenAPI completo de `apiRest`. |
| `index.html` (con `apiRest`) | Se conservó la app integrada; la página de demostración de `apiRest` se guardó como `demo-api.html`. |

### Cambios nuevos
| Archivo | Cambio | Estado |
|---|---|---|
| `sw.js` | La caché sin conexión incluye todos los módulos que necesita la app (`app.js`, `wallet.js`, `storage.js`, `cripto.js`, `emisor-prueba.js`, `demo-consola.js`, `vendor/dexie.mjs`). `CACHE_VERSION` en `v4`. | v3 en commit `f83d3c6`; v4 sin commit |
| `src/js/emisor-prueba.js` | Boleto de demostración **BOL-003**: se firma con el asiento `B07` y después se cambia a `VIP - Fila 1, Asiento 1` conservando la firma. | Commit `26a7576` |
| `src/js/demo-consola.js` (nuevo) | Funciones `falsificar()` y `restaurar()` para usar desde la consola del navegador. | Sin commit |
| `src/js/app.js` | Importa `demo-consola.js`. | Sin commit |
| `tests/integracion/test.mjs` | 13 pruebas nuevas: 5 del boleto alterado BOL-003 y 8 de falsificar/restaurar. | 5 en commit `26a7576`; 8 sin commit |

Nada de esto se ha subido a GitHub.

---

## 2. Requisitos
- Node.js (probado con v24).
- Chrome o Edge.
- La carpeta del proyecto en la rama con estos cambios (`demo-falsificacion`).

## 3. Instalar y correr las pruebas
En la terminal, dentro de la carpeta del proyecto:
```
npm install
npm test
```
Resultado esperado: `28/28` (cripto), `76/76` (storage) y `45/45` (integración).

Solo las de la demostración:
```
npm run test:integracion
```
Revisa los grupos **Pantallas** (líneas `demo alterado: …`) y **Consola**.

## 4. Abrir la wallet
```
npx serve .
```
Abre `http://localhost:3000`. No funciona abriendo `index.html` con doble clic (`file://`).

## 5. Preparación (una vez, antes de presentar)
Borra los datos del sitio para empezar con los tres boletos nuevos:
- **Chrome:** F12 → **Application** → **Storage** → **Clear site data**.
- **Edge:** F12 → **Aplicación** (si no aparece: Ctrl + Shift + P → "Mostrar Aplicación") → **Almacenamiento** → **Borrar datos del sitio**.
  También: `edge://settings/content/all` → `localhost` → papelera.

Después recarga con **Ctrl + Shift + R**.

## 6. Demostración
| Paso | Acción | Resultado esperado |
|---|---|---|
| 1 | **Ingresar a mi Wallet** → abrir **BOL-001** | ✓ Boleto Verificado, asiento A12, QR que cambia cada 15 s |
| 2 | **← Volver**. En F12 → **Consola**: `await falsificar("BOL-001")` | Mensaje "BOL-001 falsificado…" |
| 3 | Abrir **BOL-001** de nuevo | ✗ Firma ECDSA no válida, asiento VIP, **sin QR** |
| 4 | (Opcional) Abrir **BOL-002** | Sigue verificado: solo falla el boleto alterado |
| 5 | **← Volver**. En la consola: `await restaurar("BOL-001")` | Mensaje "BOL-001 restaurado…" |
| 6 | Abrir **BOL-001** de nuevo | ✓ Boleto Verificado, asiento A12, QR |

**BOL-003** ("Boleto alterado (demostración)") ya viene alterado desde el inicio; sirve como ejemplo fijo sin usar la consola.

Otras formas de usarlo:
```js
await falsificar("BOL-002")                 // otro boleto
await falsificar("BOL-001", { seat: "Z99" })  // otro cambio
await falsificar("BOL-001", { date: "01/01/2030" })
```
Usa el mismo ID en `falsificar` y `restaurar`.

### Qué explicar
- `falsificar` solo cambia datos del boleto; **no puede** cambiar ni rehacer la firma, porque la wallet nunca tiene la clave privada del emisor. Es lo que podría hacer un atacante.
- El boleto falsificado se guarda **cifrado con AES-GCM**, igual que los demás, y aun así se detecta.
- Al restaurar los datos originales, **la misma firma vuelve a ser válida**: lo que falla no es la firma, sino que los datos ya no son los firmados.
- En F12 → Aplicación → IndexedDB los boletos se ven cifrados; editarlos a mano los deja como "no se pudo descifrar".

## 7. Si algo no sale
| Lo que ves | Causa | Solución |
|---|---|---|
| La consola no deja pegar | Protección del navegador | Escribe `allow pasting` y Enter |
| `falsificar is not defined` | Archivos viejos en la caché | Paso 5 (borrar datos + Ctrl + Shift + R) |
| `Promise {<pending>}` | Falta `await` | `await falsificar("BOL-001")` |
| `No hay datos originales de …` | ID mal escrito | Mayúsculas, guion y comillas: `"BOL-001"` |
| `El boleto … no existe` | Se borraron los datos del sitio | Recarga la página |
| El boleto no cambia | La pantalla del detalle no se actualiza sola | **← Volver** y abrirlo otra vez |
| Sigue "no verificado" tras restaurar | Se restauró otro ID (p. ej. se abre BOL-003 y se restauró BOL-001) | `restaurar` con el ID del boleto que estás viendo |
| BOL-003 sale verificado | Se restauró antes | `await falsificar("BOL-003")` o paso 5 |
| "Verificando firma…" no termina | Otra pestaña con versión vieja bloquea la base | Cierra las demás pestañas de `localhost:3000` y recarga |

## 8. Quitar la demostración (versión final)
Cuando se integre el Módulo 4:
1. Borrar `src/js/demo-consola.js` y su línea `import "./demo-consola.js"` en `src/js/app.js`.
2. Borrar `src/js/emisor-prueba.js` (incluye BOL-003) y su uso en `src/js/wallet.js`.
3. Quitar ambos de `APP_SHELL` en `sw.js` y subir `CACHE_VERSION`.
4. Quitar el grupo **Consola** y las pruebas `demo alterado` de `tests/integracion/test.mjs`.
