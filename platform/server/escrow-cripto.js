'use strict';
// =====================================================================
// El sobre cifrado de la custodia de frases de paso. Solo criptografia.
//
// POR QUE ESTA APARTE DE escrow.js
// Porque es el unico trozo de la custodia que puede fallar en silencio. Si
// cifrar y descifrar no son inversos exactos, el sintoma no aparece al
// guardar: aparece meses despues, el dia que un cliente ha perdido la frase
// y esto era su copia de seguridad. Ese dia no hay segunda oportunidad.
//
// Sin express, sin pg y sin nada del servidor, para que tools/test-escrow.js
// pueda ejercitarlo sin base de datos. Un test que necesita levantar
// PostgreSQL es un test que no se ejecuta.
// =====================================================================
const crypto = require('crypto');

// Ata el criptograma a este proposito: un blob de esta tabla no se puede
// reutilizar en otro sitio que use la misma clave del servidor.
const AAD = Buffer.from('RCR-ESCROW-v1');

/**
 * Lee una clave de 32 bytes en hexadecimal del entorno.
 *
 * Devuelve null si no hay valor (la custodia queda desactivada) y LANZA si
 * hay uno mal formado. La diferencia importa: no configurar la custodia es
 * una decision, configurarla mal es un fallo, y confundirlos deja un
 * servidor que dice que guarda y no guarda.
 */
function cargaClave(valor) {
  if (!valor) return null;
  const limpio = String(valor).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(limpio)) {
    throw new Error(
      'ESCROW_KEY tiene que ser 64 caracteres hexadecimales (32 bytes). ' +
      'Generala con: node -e "console.log(require(\'crypto\')' +
      '.randomBytes(32).toString(\'hex\'))"');
  }
  const bytes = Buffer.from(limpio, 'hex');
  return {
    bytes,
    // Etiqueta DERIVADA, no la clave: identifica que clave cifro una fila
    // sin que la base contenga nada util para descifrarla. Sin ella, rotar
    // la clave convierte todas las filas anteriores en basura
    // indistinguible de un dato corrupto.
    ref: crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12),
  };
}

/**
 * Las dos claves activas: la de cifrar y, opcionalmente, la anterior.
 *
 * Se construye una sola vez al arrancar. Que la anterior siga descifrando
 * es lo que hace que rotar sea una operacion y no una migracion.
 */
function llavero(env = process.env) {
  const actual = cargaClave(env.ESCROW_KEY);
  const anterior = cargaClave(env.ESCROW_KEY_ANTERIOR);

  const disponible = () => actual !== null;

  function cifra(texto) {
    if (!actual) {
      // No se guarda en claro NUNCA, ni como respaldo. Quien llama tiene que
      // haber comprobado disponible() y responder 503.
      const e = new Error('la custodia no esta configurada: falta ESCROW_KEY');
      e.code = 'SIN_ESCROW';
      throw e;
    }
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', actual.bytes, iv);
    c.setAAD(AAD);
    const ct = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
    return { iv, ct, tag: c.getAuthTag(), ref: actual.ref };
  }

  function descifra(fila) {
    const clave = (actual && fila.key_ref === actual.ref) ? actual
      : ((anterior && fila.key_ref === anterior.ref) ? anterior : null);
    if (!clave) {
      // Se distingue de "no hay nada guardado" a proposito: el remedio es
      // otro por completo (recuperar la clave del servidor, no volver a
      // guardar la frase).
      const e = new Error(
        'la frase esta cifrada con una clave que este servidor ya no tiene');
      e.code = 'CLAVE_DESCONOCIDA';
      throw e;
    }
    const d = crypto.createDecipheriv('aes-256-gcm', clave.bytes, fila.iv);
    d.setAAD(AAD);
    d.setAuthTag(fila.tag);
    return Buffer.concat([d.update(fila.ciphertext), d.final()]).toString('utf8');
  }

  return { disponible, cifra, descifra, refActual: actual && actual.ref };
}

module.exports = { cargaClave, llavero, AAD };
