'use strict';
// =====================================================================
// Decodificadores de payload, uno por tipo de red.
//
// Esto es lo que hace posible la etapa 3 de la hoja de ruta ("cualquier
// tipo de red LoRa") sin volver a tocar el esquema: anadir un tipo de red
// es anadir un decodificador aqui y un perfil de dispositivo en la BD, no
// una rama mas en un if gigante ni una columna mas en alerts.
//
// Un decodificador recibe la envoltura ya validada y devuelve una forma
// NORMALIZADA que la ingesta sabe guardar:
//
//   {tipo: 'alarma'|'rearme'|'telemetria'|'ignorado', ...campos}
//
// Lo especifico del perfil (pixel termico, temperatura) viaja en
// `extension`, que acaba en la tabla de extension del perfil, no en el
// nucleo.
// =====================================================================

// Flags del payload de alarma (include/mesh_frame.h). No se reinterpretan:
// la fuente de verdad sigue siendo el entero flags, y `enriched` /
// `dutyOverride` que sube el router son comodidad.
const FLAG_ACTIVE        = 0x01;
const FLAG_CAM_OFFLINE   = 0x02;
const FLAG_LOW_BATT      = 0x04;
const FLAG_SIMULATED     = 0x08;
const FLAG_DUTY_OVERRIDE = 0x10;
const FLAG_ENRICHED      = 0x20;

const MSG_FIRE_ALARM  = 1;
const MSG_ALARM_CLEAR = 2;
const MSG_TELEMETRY   = 3;
const MSG_DATA        = 8;   // canales del nucleo de datos (server/datacore.js)
const MSG_SERIAL      = 9;   // fragmento del tunel serie
const MSG_SERIAL_ACK  = 10;  // acuse del tunel: es trafico de la malla, no un dato

const DC = require('./datacore');

// Entero dentro de rango, o null. Rechaza cadenas, booleanos, NaN y floats.
//
// Esto no es ceremonia de tipos: sin ello, una cadena con marcado entraba
// en la BD (la afinidad de SQLite la guardaba como TEXT), salia por
// /api/overview y el panel la interpolaba en innerHTML. O sea ejecucion de
// codigo en el navegador del operador con solo el token de ingesta, sin
// ninguna cuenta. En Postgres el INSERT fallaria, pero fallar la peticion
// de una alarma tampoco es la respuesta correcta: se descarta el campo.
function ent(v, min, max) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return null;
  if (v < min || v > max) return null;
  return v;
}

function num(v, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < min || v > max) return null;
  return v;
}

const TIPO_ALARMA = { 1: 'fire-alarm', 2: 'high-temp', 3: 'tamper', 4: 'test-alarm' };

// ---------------------------------------------------------------------
// RCR v3: la malla propietaria de este proyecto (include/mesh_frame.h).
// Contrato de la envoltura: docs/platform-api.md
// ---------------------------------------------------------------------
function rcrV3(m) {
  const p = m.payload || {};

  if (m.msgType === MSG_FIRE_ALARM || m.msgType === MSG_ALARM_CLEAR) {
    const eventId = ent(p.eventId, 0, 4294967295);
    const cameraId = ent(p.cameraId, 0, 255);
    if (eventId === null || cameraId === null) {
      return { tipo: 'invalido', error: 'payload de alarma invalido: falta eventId o cameraId' };
    }
    const flags = ent(p.flags, 0, 255) ?? 0;
    const enriched = (flags & FLAG_ENRICHED) !== 0;

    return {
      tipo: m.msgType === MSG_ALARM_CLEAR ? 'rearme' : 'alarma',
      eventId,
      kind: TIPO_ALARMA[ent(p.alarmType, 1, 255)] || 'fire-alarm',
      severity: ent(p.alarmType, 1, 255) === 4 ? 'info' : 'critical',
      flags,
      // ALARM_FLAG_SIMULATED: evento de prueba. NO avisar a emergencias.
      simulated: (flags & FLAG_SIMULATED) !== 0,
      dutyOverride: (flags & FLAG_DUTY_OVERRIDE) !== 0,
      lowBattery: (flags & FLAG_LOW_BATT) !== 0,
      cameraOffline: (flags & FLAG_CAM_OFFLINE) !== 0,
      // Solo hay pixel de verdad si la alarma viene enriquecida por la API
      // de la camara. El contacto seco da UN BIT, no coordenadas: tratar el
      // pixel 0,0 como dato real apuntaria a la esquina superior izquierda
      // del encuadre, que es un error de cientos de metros.
      enriched,
      dutyRemainingS: ent(p.dutyRemainingS, 0, 3600),
      batteryPct: ent(p.batteryPct, 0, 100),
      // Extension del perfil de camara termica.
      extension: {
        camera_id: cameraId,
        alarm_type: ent(p.alarmType, 0, 255),
        pixel_x: enriched ? ent(p.pixelX, 0, 4095) : null,
        pixel_y: enriched ? ent(p.pixelY, 0, 4095) : null,
        max_temp_c: ent(p.maxTempDeciC, -2000, 20000) != null ? p.maxTempDeciC / 10 : null,
      },
    };
  }

  if (m.msgType === MSG_TELEMETRY) {
    return {
      tipo: 'telemetria',
      batteryPct: ent(p.batteryPct, 0, 100),
      lastRssiDbm: ent(p.lastRssiDbm, -200, 20) ?? num(m.rxRssi, -200, 20),
      dutyPermille: ent(p.dutyPermille, 0, 1000),
      // Aire restante en la ventana de una hora. A 0, el nodo SOLO emitira
      // emergencias: dejara de mandar telemetria, bateria y salud. El panel
      // tiene que distinguir "nodo callado" de "nodo sin presupuesto".
      dutyRemainingS: ent(p.dutyRemainingS, 0, 3600),
      // Todo lo que es propio del perfil va al jsonb: en el esquema anterior
      // eran columnas de primer nivel para TODOS los nodos, y la etapa 2 de
      // la hoja de ruta (solar, DC, rele) las habria multiplicado.
      metricas: limpia({
        battery_mv: ent(p.batteryMv, 0, 65535),
        camera_online_mask: ent(p.cameraOnlineMask, 0, 255),
        camera_alarm_mask: ent(p.cameraAlarmMask, 0, 255),
        uptime_min: ent(p.uptimeMin, 0, 4294967295),
        rx_count: ent(p.rxCount, 0, 4294967295),
        reset_reason: ent(p.resetReason, 0, 255),
        // Interfaz de configuracion abierta en el nodo. Un AP abierto sin
        // intervencion programada es la unica senal de que alguien ha
        // abierto la puerta de un poste desde el aire.
        access_iface: ent(p.accessIface, 0, 3),
        access_left_min: ent(p.accessLeftMin, 0, 63),
      }),
    };
  }

  // Datos genericos de canales. Lo que significa cada canal en el negocio no
  // viaja en la trama: lo pondra la ficha del canal. Aqui solo hay canal,
  // tipo, valor y unidad, y eso es lo que se guarda.
  if (m.msgType === MSG_DATA) {
    const d = DC.decodificaDatos(p.hex);
    if (d.error) return { tipo: 'invalido', error: 'MSG_DATA: ' + d.error };
    return { tipo: 'datos', ...d };
  }

  // Tunel serie. Desde el firmware ed6d9d6 el router sube la trama ENTERA,
  // ya recompuesta (payload.puerto/seq/frags/n/hex). El firmware anterior
  // subia cada fragmento suelto (solo payload.hex) y la recomposicion la
  // hacia la ingesta: esa via se conserva para los nodos sin actualizar.
  if (m.msgType === MSG_SERIAL && p.puerto !== undefined) {
    const tr = DC.decodificaTrama(p);
    if (tr.error) return { tipo: 'invalido', error: 'MSG_SERIAL: ' + tr.error };
    return { tipo: 'serie-trama', ...tr };
  }
  if (m.msgType === MSG_SERIAL) {
    const f = DC.decodificaFragmento(p.hex);
    if (f.error) return { tipo: 'invalido', error: 'MSG_SERIAL: ' + f.error };
    return { tipo: 'serie', ...f };
  }

  // MSG_CLOUD_ACK, MSG_SERIAL_ACK, MSG_PING y lo que venga: se registran en
  // el log y se ignoran, igual que antes.
  return { tipo: 'ignorado', msgType: m.msgType };
}

function limpia(o) {
  for (const k of Object.keys(o)) if (o[k] == null) delete o[k];
  return o;
}

const REGISTRO = {
  'rcr-v3': rcrV3,
  // Compatibilidad: la PoC hablaba de v2 en docs/platform-api.md y la
  // envoltura JSON es la misma. El discriminante de version esta en la
  // trama LoRa, no aqui, asi que el decodificador vale igual.
  'rcr-v2': rcrV3,
};

function decodificar(decoder, m) {
  const fn = REGISTRO[decoder] || REGISTRO['rcr-v3'];
  return fn(m);
}

module.exports = {
  decodificar, REGISTRO,
  FLAG_ACTIVE, FLAG_CAM_OFFLINE, FLAG_LOW_BATT, FLAG_SIMULATED,
  FLAG_DUTY_OVERRIDE, FLAG_ENRICHED,
  MSG_FIRE_ALARM, MSG_ALARM_CLEAR, MSG_TELEMETRY, MSG_DATA, MSG_SERIAL, MSG_SERIAL_ACK,
  ent, num,
};
