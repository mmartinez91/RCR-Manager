'use strict';
// Regresion de las huellas de migracion en Windows/Linux.
// El contenido cambia si cambia SQL o un comentario, pero no por el modo en
// que Git materializa exactamente los mismos saltos de linea.
const crypto = require('crypto');
const { ficheros, huellasSql } = require('../server/esquema');

let fallos = 0;
function comprueba(nombre, condicion) {
  if (condicion) console.log('  ok   · %s', nombre);
  else { fallos++; console.error('  FALLO· %s', nombre); }
}
function hash(texto) {
  return crypto.createHash('sha256').update(texto).digest('hex').slice(0, 16);
}

const lf = 'SELECT 1;\n-- comentario\n';
const crlf = lf.replace(/\n/g, '\r\n');
const uno = ficheros().find((m) => m.version === 1);

console.log('\n[migrate] huellas portables e inmutabilidad');
comprueba('LF y CRLF tienen la misma huella canonica',
          huellasSql(lf)[0] === huellasSql(crlf)[0]);
comprueba('la variante CRLF legacy sigue siendo reconocible',
          huellasSql(lf).includes(hash(crlf)));
comprueba('un cambio real de contenido cambia la huella',
          huellasSql(lf)[0] !== huellasSql(lf + 'SELECT 2;\n')[0]);
comprueba('la 001 reconoce el hash de la base Windows existente',
          uno && uno.hashesCompatibles.includes('e261d0d47caf96c5'));

console.log('\n%s huellas de migracion  %d fallos\n', fallos ? '✗' : '✓', fallos);
process.exit(fallos ? 1 : 0);
