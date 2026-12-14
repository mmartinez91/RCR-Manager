-- =====================================================================
-- 002 · Catalogo de perfiles de dispositivo del proveedor
--
-- Perfiles globales (tenant_id NULL): los ve cualquier cliente y solo el
-- proveedor los cambia. Son los tres tipos de nodo que existen HOY en el
-- firmware RCR v3 (include/mesh_frame.h, src/main.cpp).
--
-- Deliberadamente NO se inventan perfiles para la etapa 2 de la hoja de
-- ruta (placa solar, rele, entradas/salidas): un perfil cuyo decodificador
-- no existe es peso muerto que hay que mantener y que miente sobre lo que
-- la plataforma sabe hacer. Se anaden cuando el firmware reporte esos
-- campos, y anadirlos sera un INSERT aqui, no un ALTER TABLE.
--
-- metrics describe cada magnitud: unidad, rango valido y umbral de aviso.
-- Los umbrales viven en el PERFIL, no en el cliente: "bateria baja" no
-- significa lo mismo en un nodo solar que en uno conectado a red.
-- =====================================================================

INSERT INTO device_profiles (tenant_id, slug, name, decoder, capabilities, metrics,
                             offline_after_ms)
VALUES
-- ---------------------------------------------------------------------
-- Nodo de camara termica: el caso de uso numero uno. Contacto seco de la
-- camara -> alarma inmediata, y enriquecimiento con pixel y temperatura
-- cuando contesta la API de la camara (~1 s despues, mismo eventId).
-- ---------------------------------------------------------------------
(NULL, 'rcr-camara-termica', 'Nodo de cámara térmica (RCR v3)', 'rcr-v3',
 '["fire-alarm","telemetry","duty-cycle","thermal-cameras","config-link"]'::jsonb,
 '{
    "batteryPct":       {"unidad":"%",   "min":0, "max":100, "avisoBajo":20},
    "batteryMv":        {"unidad":"mV",  "min":0, "max":65535},
    "cameraOnlineMask": {"tipo":"bitmask","bits":4,
                         "nota":"con enriquecimiento ISAPI refleja que camaras han contestado"},
    "cameraAlarmMask":  {"tipo":"bitmask","bits":4},
    "lastRssiDbm":      {"unidad":"dBm", "min":-200, "max":20},
    "uptimeMin":        {"unidad":"min", "min":0},
    "rxCount":          {"unidad":"msg", "min":0},
    "dutyPermille":     {"unidad":"‰",   "min":0, "max":1000, "avisoAlto":900},
    "dutyRemainingS":   {"unidad":"s",   "min":0, "max":3600, "avisoBajo":60,
                         "nota":"a 0 el nodo SOLO emite emergencias: callado no es lo mismo que sin presupuesto"},
    "resetReason":      {"tipo":"enum"},
    "accessIface":      {"tipo":"enum",
                         "nota":"interfaz de configuracion abierta en el nodo; abierta sin intervencion programada es la unica senal de que alguien ha abierto un poste desde el aire"}
  }'::jsonb,
 900000),

-- ---------------------------------------------------------------------
-- Repetidor puro: punto alto sin camaras. No genera alarmas, solo
-- reemite y late. Su telemetria es la misma menos las mascaras de camara.
-- ---------------------------------------------------------------------
(NULL, 'rcr-repetidor', 'Repetidor RCR v3 (sin cámaras)', 'rcr-v3',
 '["telemetry","duty-cycle","config-link"]'::jsonb,
 '{
    "batteryPct":     {"unidad":"%",   "min":0, "max":100, "avisoBajo":20},
    "batteryMv":      {"unidad":"mV",  "min":0, "max":65535},
    "lastRssiDbm":    {"unidad":"dBm", "min":-200, "max":20},
    "uptimeMin":      {"unidad":"min", "min":0},
    "rxCount":        {"unidad":"msg", "min":0},
    "dutyPermille":   {"unidad":"‰",   "min":0, "max":1000, "avisoAlto":900},
    "dutyRemainingS": {"unidad":"s",   "min":0, "max":3600, "avisoBajo":60},
    "resetReason":    {"tipo":"enum"}
  }'::jsonb,
 900000),

-- ---------------------------------------------------------------------
-- Router: la salida a internet de la malla. Es el unico que habla con
-- esta plataforma, y por eso es el que lleva credencial de ingesta.
-- ---------------------------------------------------------------------
(NULL, 'rcr-router', 'Router RCR v3 (salida WiFi/4G a la plataforma)', 'rcr-v3',
 '["telemetry","duty-cycle","uplink","config-link"]'::jsonb,
 '{
    "batteryPct":     {"unidad":"%",   "min":0, "max":100, "avisoBajo":20},
    "batteryMv":      {"unidad":"mV",  "min":0, "max":65535},
    "lastRssiDbm":    {"unidad":"dBm", "min":-200, "max":20},
    "uptimeMin":      {"unidad":"min", "min":0},
    "rxCount":        {"unidad":"msg", "min":0},
    "dutyPermille":   {"unidad":"‰",   "min":0, "max":1000},
    "dutyRemainingS": {"unidad":"s",   "min":0, "max":3600},
    "resetReason":    {"tipo":"enum"}
  }'::jsonb,
 900000);

-- El papel en la malla (nodes.role) y el perfil son cosas distintas y
-- conviene que se vea: un nodo 'sensor' podria llevar en el futuro un
-- perfil de rele o de estacion solar sin dejar de ser un sensor.
COMMENT ON TABLE device_profiles IS
  'Que ES un nodo y que sabe hacer. tenant_id NULL = catalogo del proveedor. '
  'Anadir un tipo de red LoRa (etapa 3) es anadir un perfil con su decoder, no alterar tablas.';
