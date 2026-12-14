'use strict';
// =====================================================================
// El portero de la frontera de aislamiento, como COMPROBACION y no como
// buena intencion.
//
// Row Level Security protege el plano de cliente. `control()` y
// `controlTx()` son el agujero deliberado: consultas SIN contexto de
// cliente, que hacen falta para resolver un login por correo o un token de
// ingesta antes de saber de quien es el mensaje.
//
// Ese agujero solo es seguro mientras sea PEQUENO Y CONOCIDO. Un `control()`
// nuevo colado en una ruta del panel devuelve datos de todos los clientes y
// no da ningun error. "Que el numero sea contable a ojo y este en la
// revision" no es una garantia: esto lo convierte en una cifra que falla.
//
//   node tools/test-frontera.js            comprueba
//   node tools/test-frontera.js --actualiza reescribe el inventario esperado
//
// Cuando el cambio sea legitimo, se actualiza el inventario A PROPOSITO y el
// diff del fichero deja constancia de que alguien decidio ampliar la
// frontera. Que es exactamente lo que se quiere que ocurra.
// =====================================================================
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const INVENTARIO = path.join(__dirname, 'frontera-esperada.json');
const ACTUALIZAR = process.argv.includes('--actualiza');

// Ficheros donde `control()` es legitimo. Fuera de estos, es un fallo por
// definicion: una ruta del panel no tiene por que salirse del aislamiento.
const AMBITO_LEGITIMO = new Set([
  'server/tenants.js',   // plano de control: clientes, personas, credenciales
  'server/auth.js',      // login: hay que resolver el correo antes del cliente
  'server/pg.js',        // define control() y las comprobaciones de arranque
]);

// Ficheros que pueden usar control() por ser herramientas del proveedor, no
// codigo que sirva peticiones de clientes.
const HERRAMIENTAS = /^tools\//;

function ficherosJs(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(RAIZ, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '.git', 'legacy-sqlite', 'data'].includes(e.name)) continue;
      out.push(...ficherosJs(rel));
    } else if (e.name.endsWith('.js')) {
      out.push(rel);
    }
  }
  return out;
}

function buscar() {
  const usos = [];
  for (const rel of [...ficherosJs('server'), ...ficherosJs('tools')]) {
    // Este fichero contiene la expresion que busca: contarse a si mismo solo
    // anadiria ruido al inventario.
    if (rel === 'tools/test-frontera.js') continue;
    const texto = fs.readFileSync(path.join(RAIZ, rel), 'utf8');
    texto.split('\n').forEach((linea, i) => {
      // Se busca la LLAMADA, no la palabra, y los comentarios se saltan:
      // este código está lleno de comentarios que EXPLICAN por qué control()
      // es el agujero deliberado del aislamiento, y contarlos convertiría la
      // documentación en un fallo de la prueba.
      const limpia = linea.trim();
      if (limpia.startsWith('//') || limpia.startsWith('*') ||
          limpia.startsWith('/*')) return;
      const m = /(?<![\w.])(?:pg\.)?(control|controlTx)\s*\(/.exec(linea);
      if (!m) return;
      // La definición y la exportación en pg.js no son usos.
      if (rel === 'server/pg.js' && /^\s*(async\s+)?function\s/.test(linea)) return;
      usos.push({ fichero: rel, linea: i + 1, fn: m[1], codigo: linea.trim().slice(0, 100) });
    });
  }
  return usos;
}

const usos = buscar();
const resumen = {};
for (const u of usos) resumen[u.fichero] = (resumen[u.fichero] || 0) + 1;

// --- fuera de ambito: fallo inmediato, sin inventario que valga ---------
const fuera = Object.keys(resumen).filter(
  (f) => !AMBITO_LEGITIMO.has(f) && !HERRAMIENTAS.test(f)
);

if (ACTUALIZAR) {
  fs.writeFileSync(INVENTARIO, JSON.stringify({
    nota: 'Inventario de las llamadas que se salen del aislamiento por cliente. ' +
          'Actualizalo A PROPOSITO con: node tools/test-frontera.js --actualiza',
    porFichero: resumen,
    total: usos.length,
  }, null, 2) + '\n');
  console.log('[frontera] inventario actualizado: %d usos en %d ficheros',
              usos.length, Object.keys(resumen).length);
  process.exit(0);
}

if (!fs.existsSync(INVENTARIO)) {
  console.error('[frontera] no existe %s. Crealo con --actualiza y revisa el diff.',
                path.relative(RAIZ, INVENTARIO));
  process.exit(1);
}

const esperado = JSON.parse(fs.readFileSync(INVENTARIO, 'utf8'));
let fallos = 0;

console.log('\n[frontera] llamadas que se salen del aislamiento por cliente:');
for (const f of Object.keys(resumen).sort()) {
  const marca = AMBITO_LEGITIMO.has(f) ? 'ambito de control'
              : HERRAMIENTAS.test(f) ? 'herramienta del proveedor'
              : '*** FUERA DE AMBITO ***';
  console.log('  %s  %s  (%s)', String(resumen[f]).padStart(3), f.padEnd(28), marca);
}

if (fuera.length) {
  fallos++;
  console.error('\n[frontera] FALLO: control() usado en ficheros que no deberian salirse');
  console.error('[frontera] del aislamiento por cliente:');
  for (const f of fuera) {
    for (const u of usos.filter((x) => x.fichero === f)) {
      console.error('           %s:%d  %s', u.fichero, u.linea, u.codigo);
    }
  }
  console.error('[frontera] Una ruta del panel debe usar pg.withTenant(), no control():');
  console.error('[frontera] control() devuelve datos de TODOS los clientes y no da error.');
}

for (const f of Object.keys(resumen)) {
  const antes = esperado.porFichero[f] || 0;
  if (resumen[f] > antes) {
    fallos++;
    console.error('\n[frontera] FALLO: %s pasa de %d a %d llamadas a control().',
                  f, antes, resumen[f]);
    console.error('[frontera] Cada una es un sitio donde el aislamiento no aplica.');
    console.error('[frontera] Si el cambio es correcto: node tools/test-frontera.js --actualiza');
  }
}
for (const f of Object.keys(esperado.porFichero)) {
  if ((resumen[f] || 0) < esperado.porFichero[f]) {
    console.log('[frontera] nota: %s baja de %d a %d llamadas (mejor, actualiza el inventario)',
                f, esperado.porFichero[f], resumen[f] || 0);
  }
}

console.log('\n%s  %d llamadas en total (esperadas %d)\n',
            fallos ? '✗ LA FRONTERA HA CRECIDO' : '✓ frontera sin cambios',
            usos.length, esperado.total);
process.exit(fallos ? 1 : 0);
