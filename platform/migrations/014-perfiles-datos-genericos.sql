-- =====================================================================
-- 014 · Perfiles de los casos de uso del contrato de datos v3
--
-- docs/datos-genericos.md: agricultura, ganaderia extensiva y camaras
-- termicas autonomas son CONFIGURACION del mismo firmware (canales con
-- fuente: modbus, din, dout, pulsos, adc, sistema, gps). El 002 dejaba los
-- perfiles de rele, solar y E/S para cuando el firmware los reportara; desde
-- El firmware (datos v3) los reporta, todos por MSG_DATA.
--
-- Los valores de los canales no van en metrics: lo que significa cada canal
-- lo pone la ficha del canal, no el perfil (server/decoders.js).
--
-- Lo que de verdad cambia entre perfiles es offline_after_ms:
--
--  · Un COLLAR es un nodo dormido: despierta cada dormido.cicloS, manda una
--    trama con todos sus canales y vuelve a dormir. No manda latidos ni HELLO
--    entre ciclos, asi que "caido" es "no ha llegado su trama en 2 ciclos"
--    (datos-genericos.md §5). Con el ciclo de la plantilla (900 s) son 30 min.
--    Un collar con otro ciclo necesita un perfil propio del cliente con su
--    propio umbral: el perfil es por TIPO de nodo, no por nodo.
--  · Agricultura y camara autonoma son nodos despiertos con latido normal:
--    el mismo umbral que los perfiles RCR (tres latidos de 5 min).
-- =====================================================================

INSERT INTO device_profiles (tenant_id, slug, name, decoder, capabilities, metrics,
                             offline_after_ms)
VALUES
(NULL, 'collar-ganaderia', 'Collar de ganadería (GPS, nodo dormido)', 'rcr-v3',
 '["telemetry","gps","geofence","sleepy","config-link"]'::jsonb, '{}'::jsonb,
 1800000),
(NULL, 'nodo-agricultura', 'Nodo de agricultura (riego y cultivo)', 'rcr-v3',
 '["telemetry","duty-cycle","relay","solar","config-link"]'::jsonb, '{}'::jsonb,
 900000),
(NULL, 'camara-autonoma', 'Cámara térmica autónoma con placa solar', 'rcr-v3',
 '["fire-alarm","telemetry","duty-cycle","solar","config-link"]'::jsonb, '{}'::jsonb,
 900000);
