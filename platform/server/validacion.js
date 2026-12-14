'use strict';
// =====================================================================
// Validadores de entrada, compartidos por las rutas.
//
// Todos devuelven el valor limpio o null, y NUNCA lanzan: la ruta decide
// si un null es "no lo mandaron" (y se conserva lo que habia) o "lo
// mandaron mal" (y es un 400). Confundir esas dos cosas es como se acaba
// borrando el nombre de un nodo porque el formulario no envio el campo.
//
// El tipo importa mas de lo que parece: en el esquema anterior los
// numericos entraban sin comprobar, SQLite guardaba como TEXT lo que no
// fuera numero, y el panel lo interpolaba en innerHTML. O sea ejecucion de
// codigo en el navegador del operador con solo el token de ingesta.
// =====================================================================

// Numero finito dentro de rango. Rechaza cadenas, booleanos y NaN: un "12"
// que llega como texto es un formulario mal montado, y tragarselo esconde
// el fallo hasta que alguien compara dos posiciones y no cuadran.
function num(v, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < min || v > max) return null;
  return v;
}

function ent(v, min, max) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return null;
  if (v < min || v > max) return null;
  return v;
}

// Cadena no vacia y acotada. Se recorta, porque un nombre con espacios al
// final no es un nombre distinto y acaba pareciendo un duplicado.
function str(v, maxLen) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length && s.length <= maxLen ? s : null;
}

// Cadena que puede estar vacia (para borrar una nota, por ejemplo).
function strOpcional(v, maxLen) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length <= maxLen ? s : null;
}

// Identificador legible: minusculas, digitos y guiones. Se usa para el slug
// de una red, que acaba en el fichero de provision y en el nombre de la
// plantilla del flasher.
function slug(v, maxLen = 40) {
  const s = str(v, maxLen);
  if (!s) return null;
  const bajo = s.toLowerCase();
  return /^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bajo) && bajo.length >= 2 ? bajo : null;
}

// Direccion de nodo: el NODE_ID compilado en el firmware.
function nodeAddr(v) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return ent(n, 1, 65534);
}

function uno(v, permitidos) {
  return typeof v === 'string' && permitidos.includes(v) ? v : null;
}

function bool(v) {
  return typeof v === 'boolean' ? v : null;
}

module.exports = { num, ent, str, strOpcional, slug, nodeAddr, uno, bool };
