'use strict';
// =====================================================================
// Decodificacion de las tramas genericas del firmware:
//
//   MSG_DATA   (8)  canales del nucleo de datos
//                   [flags][canal][tipo][valor][canal][tipo][valor]...
//   MSG_SERIAL (9)  una trama del tunel serie (RS-485 tal cual). Desde el
//                   firmware ed6d9d6 el ROUTER la recompone y sube la trama
//                   entera: payload = { puerto, seq, frags, n, hex }.
//                   El firmware anterior subia cada fragmento suelto:
//                   [puerto][seq][indice<<4|total][destino 2B][datos <= 41 B]
//                   y esa via se conserva (ver decodificaFragmento).
//
// El router NO interpreta nada: sube el payload descifrado en hex
// (payload.hex, src/uplink.cpp). Asi un tipo de valor nuevo en los nodos de
// campo solo exige actualizar ESTE fichero, no reflashear los routers.
//
// La tabla de tipos es espejo EXACTO de firmware/lib/datacore/src/
// value_types.cpp y de TIPOS en firmware/tools/banco/banco.py. Solo puede
// CRECER: cambiar la escala de un codigo existente haria que se leyeran mal
// los datos de los nodos ya instalados sin ningun error a la vista. Y un tipo
// desconocido invalida la trama entera, porque no se sabe cuanto saltar: por
// eso un tipo nuevo se anade aqui ANTES que en los nodos.
// =====================================================================

// codigo: [nombre, bytes, conSigno, escala, unidad]
const TIPOS = {
  0x00: ['ERROR', 1, false, 1, ''],
  0x01: ['DIGITAL_IN', 1, false, 1, ''],
  0x02: ['DIGITAL_OUT', 1, false, 1, ''],
  0x03: ['COUNTER', 4, false, 1, ''],
  0x10: ['TEMPERATURE', 2, true, 0.1, 'C'],
  0x11: ['HUMIDITY', 1, false, 0.5, '%'],
  0x12: ['PRESSURE', 2, false, 0.1, 'hPa'],
  0x13: ['ILLUMINANCE', 2, false, 1, 'lx'],
  0x14: ['VOLTAGE', 2, false, 1, 'mV'],
  0x15: ['CURRENT', 2, true, 1, 'mA'],
  0x16: ['SOIL_MOISTURE', 2, false, 0.1, '%VWC'],
  0x17: ['CONDUCTIVITY', 2, false, 1, 'uS/cm'],
  0x18: ['PH', 2, false, 0.01, 'pH'],
  0x19: ['LEVEL', 2, false, 1, 'mm'],
  // Contrato v3 (docs/datos-genericos.md §1): ganaderia, agricultura y
  // camaras autonomas.
  0x1A: ['PERCENT', 1, false, 1, '%'],
  0x1B: ['ALTITUDE', 2, true, 1, 'm'],
  0x1C: ['SPEED', 2, false, 0.1, 'km/h'],
  0x1D: ['DISTANCE', 4, false, 1, 'm'],
  0x20: ['RAW_I16', 2, true, 1, ''],
  0x21: ['RAW_I32', 4, true, 1, ''],
  // Cambio de estado de alarma de UN canal (firmware, value_types.h). Viaja en
  // la misma trama que el valor que lo provoca. Bit 0: entra (1) o sale (0);
  // bit 1: umbral bajo (1) o alto (0); bits 2-3: prioridad (0 info, 1 aviso,
  // 2 critica). Existe porque FRAME_FLAG_ALARM es de trama entera.
  0x30: ['ALARM_STATE', 1, false, 1, ''],
  // Identificador de trama para el acuse (firmware, datos_acuse.h): 2 bytes
  // sin signo en el CANAL 0, justo detras del byte de flags, solo en tramas
  // CRITICAL o ALARM. Se conserva entre reintentos (que llevan msgId nuevo,
  // porque el msgId es parte del nonce del cifrado): es la clave de dedup.
  0x31: ['FRAME_ID', 2, false, 1, ''],
  // Tipos COMPUESTOS (0x40-0x4F): el valor es una estructura little endian,
  // no un numero. Se decodifican con COMPUESTOS y el valor es un objeto.
  0x40: ['POSITION', 8, false, 1, ''],
  0x41: ['THERMAL_SPOT', 6, false, 1, 'C'],
};

// Lectores de los compuestos. Devuelven el objeto valor, o null si los
// campos no tienen sentido (una latitud de 300 grados no es una posicion: es
// un codificador roto, y pintarla en el mapa seria peor que rechazarla).
const COMPUESTOS = {
  // int32 lat, int32 lon en 1e-7 grados (WGS84)
  0x40: (b, p) => {
    const lat = b.readInt32LE(p) / 1e7;
    const lon = b.readInt32LE(p + 4) / 1e7;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat: Number(lat.toFixed(7)), lon: Number(lon.toFixed(7)) };
  },
  // uint16 x, uint16 y (pixel de la matriz termica), int16 t en 0,1 C
  0x41: (b, p) => ({ x: b.readUInt16LE(p), y: b.readUInt16LE(p + 2),
                     t: Number((b.readInt16LE(p + 4) / 10).toFixed(1)) }),
};

const PRIORIDADES = ['info', 'aviso', 'critica'];

// Codigos que viajan en un elemento ERROR (value_types.h, ErrorCode)
const ERRORES = {
  1: 'sin respuesta',
  2: 'CRC',
  3: 'respuesta con forma inesperada',
  4: 'fuera del rango del tipo',
  5: 'lazo 4-20 mA abierto (cable cortado o sensor sin alimentar)',
  6: 'GPS sin posición (sin fix)',
};

function textoError(codigo) {
  if (codigo & 0x80) return `excepcion Modbus ${codigo & 0x7f}`;
  return ERRORES[codigo] || `codigo ${codigo}`;
}

// Flags del primer byte de MSG_DATA (lib/datacore/src/selector.h)
const FRAME_FLAG_MORE = 0x01;
const FRAME_FLAG_CRITICAL = 0x02;
const FRAME_FLAG_ALARM = 0x04;

// Tunel serie (include/serie_lora.h)
const SERIE_CABECERA = 5;
const SERIE_DATOS_FRAG = 41;
const SERIE_MAX_FRAG = 7;
const SERIE_DESTINO_ROUTER = 0xffff;

// El payload mas largo de la malla es de 46 bytes (64 - 14 de cabecera - 4
// de MIC). Una cadena mas larga no puede venir de un nodo.
const PAYLOAD_MAX = 46;
// Trama serie recompuesta por el router: el firmware la recorta a 300 B
// (UplinkManager::publishSerial); el tunel lleva como mucho 7 x 41 = 287.
const TRAMA_SERIE_MAX = 300;

// hex -> Buffer, o null. Estricto: sin espacios, par, solo [0-9a-f].
function deHex(hex, maxBytes = PAYLOAD_MAX) {
  if (typeof hex !== 'string' || hex.length === 0 || hex.length % 2 !== 0) return null;
  if (hex.length > maxBytes * 2 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  return Buffer.from(hex, 'hex');
}

function leeEntero(buf, pos, bytes, conSigno) {
  let u = 0n;
  for (let i = 0; i < bytes; i++) u |= BigInt(buf[pos + i]) << BigInt(8 * i);
  if (conSigno && (u & (1n << BigInt(8 * bytes - 1)))) u -= 1n << BigInt(8 * bytes);
  return Number(u);
}

// Valor fisico redondeado a la resolucion del tipo, sin colas de coma
// flotante (21.400000000000002 -> 21.4).
function fisico(raw, escala) {
  const decimales = escala >= 1 ? 0 : Math.round(-Math.log10(escala));
  return Number((raw * escala).toFixed(decimales));
}

// MSG_DATA -> { flags, mas, critica, alarma, elementos: [...] } o { error }
// maxBytes: 46 en la malla; LoRaWAN admite payloads mas largos.
function decodificaDatos(hex, maxBytes = PAYLOAD_MAX) {
  const b = deHex(hex, maxBytes);
  if (!b) return { error: 'payload.hex ausente o mal formado' };
  const flags = b[0];
  const elementos = [];
  let frameId = null;
  let pos = 1;
  while (pos < b.length) {
    if (b.length - pos < 2) return { error: `elemento truncado en el byte ${pos}` };
    const canal = b[pos];
    const codigo = b[pos + 1];
    const t = TIPOS[codigo];
    if (!t) return { error: `tipo 0x${codigo.toString(16)} desconocido en el canal ${canal}` };
    const [nombre, bytes, conSigno, escala, unidad] = t;
    if (b.length - pos < 2 + bytes) return { error: `valor truncado en el canal ${canal}` };
    if (COMPUESTOS[codigo]) {
      const valor = COMPUESTOS[codigo](b, pos + 2);
      if (!valor) return { error: `${nombre} fuera de rango en el canal ${canal}` };
      elementos.push({ canal, tipo: nombre, valor, unidad, compuesto: true });
      pos += 2 + bytes;
      continue;
    }
    const raw = leeEntero(b, pos + 2, bytes, conSigno);
    if (codigo === 0x00) {
      elementos.push({ canal, error: raw, texto: textoError(raw) });
    } else if (codigo === 0x31) {
      // No es un dato: identifica la trama. Fuera del canal 0, o repetido,
      // es una trama mal construida y se rechaza entera.
      if (canal !== 0 || frameId !== null) {
        return { error: `FRAME_ID ${canal !== 0 ? 'fuera del canal 0' : 'repetido'}` };
      }
      frameId = raw;
    } else if (codigo === 0x30) {
      elementos.push({ canal, alarma: {
        activa: (raw & 0x01) !== 0,
        umbral: (raw & 0x02) ? 'bajo' : 'alto',
        prioridad: PRIORIDADES[(raw >> 2) & 0x03] || 'desconocida',
      } });
    } else {
      elementos.push({ canal, tipo: nombre, raw, valor: fisico(raw, escala), unidad });
    }
    pos += 2 + bytes;
  }
  return {
    flags,
    mas: (flags & FRAME_FLAG_MORE) !== 0,
    critica: (flags & FRAME_FLAG_CRITICAL) !== 0,
    alarma: (flags & FRAME_FLAG_ALARM) !== 0,
    frameId,
    elementos,
  };
}

// MSG_SERIAL -> un fragmento { puerto, seq, indice, total, destino, datos } o { error }
function decodificaFragmento(hex) {
  const b = deHex(hex);
  if (!b) return { error: 'payload.hex ausente o mal formado' };
  if (b.length <= SERIE_CABECERA) return { error: 'fragmento sin datos' };
  const indice = b[2] >> 4;
  const total = b[2] & 0x0f;
  const datos = b.subarray(SERIE_CABECERA);
  // Mismas reglas que el receptor del firmware (serie_lora.cpp): todos los
  // fragmentos menos el ultimo van llenos, o no se sabria donde va cada uno.
  if (total === 0 || total > SERIE_MAX_FRAG || indice >= total ||
      datos.length > SERIE_DATOS_FRAG ||
      (indice + 1 < total && datos.length !== SERIE_DATOS_FRAG)) {
    return { error: `fragmento malformado (${indice}/${total}, ${datos.length} B)` };
  }
  return {
    puerto: b[0],
    seq: b[1],
    indice,
    total,
    destino: b[3] | (b[4] << 8),
    datos,
  };
}

// MSG_SERIAL recompuesto por el router -> { puerto, seq, frags, datos } o { error }
function decodificaTrama(p) {
  const ent = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  if (!ent(p.puerto, 0, 255) || !ent(p.seq, 0, 255) || !ent(p.frags, 1, 15)) {
    return { error: 'puerto, seq o frags fuera de rango' };
  }
  const datos = deHex(p.hex, TRAMA_SERIE_MAX);
  if (!datos) return { error: 'payload.hex ausente o mal formado' };
  // n lo cuenta el router aparte del hex: si no cuadran, algo se corto.
  if (p.n !== undefined && p.n !== datos.length) {
    return { error: `n=${p.n} pero el hex trae ${datos.length} B` };
  }
  return { puerto: p.puerto, seq: p.seq, frags: p.frags, datos };
}

// Texto legible de una trama serie: lo imprimible tal cual, el resto como '.'
function textoLegible(buf) {
  let s = '';
  for (const c of buf) s += (c >= 0x20 && c < 0x7f) ? String.fromCharCode(c) : '.';
  return s;
}

module.exports = {
  TIPOS, COMPUESTOS, ERRORES, textoError, decodificaDatos, decodificaFragmento, decodificaTrama,
  textoLegible, deHex, TRAMA_SERIE_MAX,
  FRAME_FLAG_MORE, FRAME_FLAG_CRITICAL, FRAME_FLAG_ALARM,
  SERIE_CABECERA, SERIE_DATOS_FRAG, SERIE_MAX_FRAG, SERIE_DESTINO_ROUTER, PAYLOAD_MAX,
};
