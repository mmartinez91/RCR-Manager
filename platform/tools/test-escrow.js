'use strict';
// =====================================================================
// Pruebas del sobre cifrado de la custodia de frases de paso.
//
// SIN BASE DE DATOS a proposito. Lo que se comprueba aqui es el unico
// trozo de la custodia que puede fallar en silencio: el criptograma. Si
// cifra() y descifra() no son inversos exactos, o si un blob cifrado con
// una clave se puede descifrar con otra, el sintoma no aparece al guardar.
// Aparece meses despues, el dia que un cliente ha perdido la frase y esto
// era su copia de seguridad. Ese dia no hay segunda oportunidad.
//
//   node tools/test-escrow.js
// =====================================================================
const crypto = require('crypto');
const path = require('path');

let fallos = 0;

function check(nombre, obtenido, esperado) {
  const ok = JSON.stringify(obtenido) === JSON.stringify(esperado);
  if (!ok) fallos++;
  console.log(`  ${ok ? 'OK  ' : 'FALLA'} ${nombre}`);
  if (!ok) {
    console.log(`        esperado ${JSON.stringify(esperado)}`);
    console.log(`        obtenido ${JSON.stringify(obtenido)}`);
  }
}

function checkLanza(nombre, fn, codigoEsperado) {
  try {
    fn();
    fallos++;
    console.log(`  FALLA ${nombre} (no lanzo nada)`);
  } catch (e) {
    const ok = codigoEsperado ? e.code === codigoEsperado : true;
    if (!ok) fallos++;
    console.log(`  ${ok ? 'OK  ' : 'FALLA'} ${nombre}`);
    if (!ok) console.log(`        codigo ${e.code}, esperado ${codigoEsperado}`);
  }
}

// llavero() toma el entorno como argumento, asi que probar la rotacion es
// construir dos llaveros y no recargar modulos. Es la diferencia entre un
// test que ejercita el camino real y uno que ejercita una puerta de atras
// puesta para el test.
const cripto = require(path.join(__dirname, '..', 'server', 'escrow-cripto'));

function cargaCon(actual, anterior) {
  const env = {};
  if (actual !== null) env.ESCROW_KEY = actual;
  if (anterior !== null) env.ESCROW_KEY_ANTERIOR = anterior;
  return { ...cripto.llavero(env), cargaClave: cripto.cargaClave };
}

const K1 = 'a'.repeat(64);
const K2 = crypto.randomBytes(32).toString('hex');

console.log('Falla cerrado: sin clave no hay custodia');
{
  const m = cargaCon(null, null);
  check('disponible() es false', m.disponible(), false);
  // Lo que NO puede pasar es que guarde en claro. Que reviente es correcto:
  // la ruta comprueba disponible() antes de llamar a cifra().
  checkLanza('cifrar sin clave lanza SIN_ESCROW',
    () => m.cifra('frase-de-paso'), 'SIN_ESCROW');
}

console.log('\nClaves mal puestas se rechazan al cargar, no al usar');
{
  const m = cargaCon(K1, null);
  for (const mala of ['', 'abc', 'z'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
    if (mala === '') {
      check('cadena vacia -> sin custodia (no es un error)',
        m.cargaClave(mala), null);
      continue;
    }
    checkLanza(`"${mala.slice(0, 12)}..." se rechaza`, () => m.cargaClave(mala));
  }
  check('64 hex validos cargan', typeof m.cargaClave(K2).ref, 'string');
  check('la etiqueta no es la clave', m.cargaClave(K1).ref === K1, false);
  check('y es corta (12)', m.cargaClave(K1).ref.length, 12);
  // Etiquetas iguales para claves iguales, distintas para distintas: es lo
  // que permite saber que fila descifra con que clave.
  check('misma clave -> misma etiqueta',
    m.cargaClave(K1).ref, m.cargaClave(K1.toUpperCase()).ref);
  check('claves distintas -> etiquetas distintas',
    m.cargaClave(K1).ref === m.cargaClave(K2).ref, false);
}

console.log('\nIda y vuelta');
{
  const m = cargaCon(K1, null);
  const frases = [
    'frase-de-paso-1',
    '12345678',                                  // el minimo del firmware
    'x'.repeat(63),                              // el maximo
    'con espacios y $imbolo$ #raros% |ok|',
    '~!@#$%^&*()_+-=[]{};:\'",.<>/?`\\',          // todo el ASCII imprimible raro
  ];
  for (const f of frases) {
    const s = m.cifra(f);
    const vuelta = m.descifra({
      key_ref: s.ref, iv: s.iv, ciphertext: s.ct, tag: s.tag,
    });
    check(`vuelve igual (${f.length} car.)`, vuelta, f);
  }

  const a = m.cifra('la misma frase');
  const b = m.cifra('la misma frase');
  // Con IV aleatorio, dos filas con la misma frase tienen criptogramas
  // distintos. Si fueran iguales, un volcado de la tabla diria QUE CLIENTES
  // comparten frase sin descifrar nada.
  check('dos cifrados de lo mismo NO son iguales',
    a.ct.equals(b.ct), false);
  check('y los IV tampoco', a.iv.equals(b.iv), false);
  check('IV de 12 bytes (el estandar de GCM)', a.iv.length, 12);
  check('etiqueta de autenticacion de 16', a.tag.length, 16);
  check('el criptograma mide lo que el texto', a.ct.length, 'la misma frase'.length);
}

console.log('\nManipular el criptograma se detecta');
{
  const m = cargaCon(K1, null);
  const s = m.cifra('frase-de-paso-1');
  const tocado = (campo) => {
    const copia = {
      key_ref: s.ref, iv: Buffer.from(s.iv),
      ciphertext: Buffer.from(s.ct), tag: Buffer.from(s.tag),
    };
    copia[campo][0] ^= 0xFF;
    return copia;
  };
  // GCM autentica: cualquier bit cambiado da error en lugar de devolver una
  // frase distinta. Sin esto, alguien con acceso de escritura a la tabla
  // podria sustituir la frase de un cliente por una que el conozca.
  checkLanza('un bit del criptograma cambiado', () => m.descifra(tocado('ciphertext')));
  checkLanza('un bit del IV cambiado', () => m.descifra(tocado('iv')));
  checkLanza('un bit de la etiqueta cambiado', () => m.descifra(tocado('tag')));
}

console.log('\nUna clave no descifra lo de otra');
{
  const uno = cargaCon(K1, null);
  const s = uno.cifra('frase-de-paso-1');
  const otro = cargaCon(K2, null);
  // La etiqueta no coincide, asi que ni se intenta: se distingue de "no hay
  // nada guardado" porque el remedio es otro (recuperar la clave del
  // servidor, no volver a guardar la frase).
  checkLanza('con otra ESCROW_KEY -> CLAVE_DESCONOCIDA',
    () => otro.descifra({ key_ref: s.ref, iv: s.iv, ciphertext: s.ct, tag: s.tag }),
    'CLAVE_DESCONOCIDA');
}

console.log('\nRotacion: lo guardado con la clave vieja se sigue leyendo');
{
  const viejo = cargaCon(K1, null);
  const antiguo = viejo.cifra('frase-de-antes');

  // Se rota: la nueva a ESCROW_KEY, la vieja a ESCROW_KEY_ANTERIOR.
  const rotado = cargaCon(K2, K1);
  check('lo viejo se sigue descifrando',
    rotado.descifra({
      key_ref: antiguo.ref, iv: antiguo.iv,
      ciphertext: antiguo.ct, tag: antiguo.tag,
    }), 'frase-de-antes');

  const nuevo = rotado.cifra('frase-de-ahora');
  check('lo nuevo se cifra con la NUEVA',
    nuevo.ref === antiguo.ref, false);
  check('y se descifra', rotado.descifra({
    key_ref: nuevo.ref, iv: nuevo.iv, ciphertext: nuevo.ct, tag: nuevo.tag,
  }), 'frase-de-ahora');

  // Y al retirar la vieja del entorno, lo que quedara sin reescribir avisa
  // en lugar de devolver basura.
  const solaNueva = cargaCon(K2, null);
  checkLanza('retirada la vieja, lo antiguo avisa',
    () => solaNueva.descifra({
      key_ref: antiguo.ref, iv: antiguo.iv,
      ciphertext: antiguo.ct, tag: antiguo.tag,
    }), 'CLAVE_DESCONOCIDA');
}

console.log('\nEl proposito esta atado al criptograma (AAD)');
{
  const m = cargaCon(K1, null);
  const s = m.cifra('frase-de-paso-1');
  // Un blob de esta tabla no se puede descifrar como si fuera de otro sitio
  // que use la misma clave: el AAD forma parte de lo autenticado.
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(K1, 'hex'), s.iv);
  d.setAAD(Buffer.from('OTRO-PROPOSITO'));
  d.setAuthTag(s.tag);
  checkLanza('con otro AAD no se abre', () => Buffer.concat([d.update(s.ct), d.final()]));
}

console.log('\nLa clave del servidor no acaba en la fila');
{
  const m = cargaCon(K1, null);
  const s = m.cifra('frase-de-paso-1');
  const fila = Buffer.concat([Buffer.from(s.ref), s.iv, s.ct, s.tag]).toString('hex');
  // Comprobacion tonta y valiosa: que ningun trozo de 8 bytes de la clave
  // aparezca en lo que se guarda.
  const clave = Buffer.from(K1, 'hex').toString('hex');
  let filtrado = false;
  for (let i = 0; i + 16 <= clave.length; i += 2) {
    if (fila.includes(clave.slice(i, i + 16))) filtrado = true;
  }
  check('ni 8 bytes seguidos de la clave en la fila', filtrado, false);
}

console.log();
if (fallos) {
  console.log(`${fallos} comprobaciones FALLAN`);
  process.exit(1);
}
console.log('El sobre cifrado de la custodia es correcto.');
