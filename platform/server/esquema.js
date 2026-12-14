'use strict';
// =====================================================================
// Lectura de los ficheros de migracion. Modulo aparte y sin dependencias
// de configuracion a proposito:
//
// el servidor necesita saber QUE VERSION DE ESQUEMA trae este codigo, para
// negarse a servir contra una base que no sea esa. Pero el servidor NO debe
// tener nunca la credencial del rol dueno de la base: si lo importase de
// migrate.js, arrastraria su comprobacion de DATABASE_ADMIN_URL y obligaria
// a poner en produccion una credencial que solo hacen falta las migraciones.
// =====================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, '..', 'migrations');

function hashCorto(texto) {
  return crypto.createHash('sha256').update(texto).digest('hex').slice(0, 16);
}

// Git puede materializar el mismo fichero con LF o CRLF segun el host. El
// SQL es identico, pero hashear los bytes crudos hizo que una base creada en
// Windows pareciese incompatible despues de otro checkout. La huella que se
// guarda desde ahora es la canonica LF; al leer bases antiguas se aceptan
// exclusivamente las dos representaciones de fin de linea del MISMO texto.
// Un cambio de comentario o SQL sigue cambiando ambas y continua abortando.
function huellasSql(sql) {
  const lf = sql.replace(/\r\n?/g, '\n');
  const crlf = lf.replace(/\n/g, '\r\n');
  return [...new Set([hashCorto(lf), hashCorto(crlf)])];
}

function ficheros() {
  if (!fs.existsSync(DIR)) return [];
  return fs
    .readdirSync(DIR)
    .filter((f) => /^\d{3,}[-_].+\.sql$/.test(f))
    .sort()
    .map((f) => {
      const sql = fs.readFileSync(path.join(DIR, f), 'utf8');
      const hashesCompatibles = huellasSql(sql);
      return {
        nombre: f,
        version: Number(f.match(/^(\d+)/)[1]),
        sql,
        // El primero siempre es la huella canonica LF. Las alternativas solo
        // sirven para reconocer registros legacy creados con CRLF.
        hash: hashesCompatibles[0],
        hashesCompatibles,
      };
    });
}

// Version de esquema que trae ESTE codigo: la mas alta de sus ficheros.
function versionDelCodigo() {
  const todos = ficheros();
  return todos.length ? todos[todos.length - 1].version : 0;
}

module.exports = { ficheros, versionDelCodigo, huellasSql, DIR };
