-- =====================================================================
-- 013 · Dispositivos LoRaWAN estandar
--
-- Hasta aqui una red 'lorawan' era solo una etiqueta: se podia crear, pero
-- no habia por donde entrar ni con que identificar a sus dispositivos.
--
-- En LoRaWAN la plataforma NO habla con la radio: lo hace el servidor de red
-- (ChirpStack, The Things Network), que ya deduplica lo que oyen varios
-- gateways, gestiona las claves y el join, y nos reenvia cada uplink por
-- webhook (POST /api/t/<cliente>/lorawan/<proveedor>, server/lorawan.js).
--
-- El dispositivo se identifica por su DevEUI, de 64 bits: no cabe en
-- node_addr (1..65534), que es el NODE_ID de nuestra malla. node_addr se
-- conserva igualmente -- es la clave por la que el panel, la API y la app
-- nombran un nodo dentro de su red --, y para los LoRaWAN lo asigna la
-- plataforma al darlo de alta.
-- =====================================================================

ALTER TABLE nodes ADD COLUMN dev_eui text
  CHECK (dev_eui IS NULL OR dev_eui ~ '^[0-9a-f]{16}$');

-- Un DevEUI identifica UN dispositivo en una red. Entre clientes distintos
-- no se impide (cada uno puede tener su propio servidor de red, y un DevEUI
-- mal configurado de fabrica no debe bloquear al vecino): la frontera es la
-- credencial, que ya dice de que red es el mensaje.
CREATE UNIQUE INDEX nodes_dev_eui_red ON nodes (network_id, dev_eui)
  WHERE dev_eui IS NOT NULL;

COMMENT ON COLUMN nodes.dev_eui IS
  'DevEUI de un dispositivo LoRaWAN, 16 hex en minusculas. NULL en los nodos '
  'de la malla RCR, que se identifican por node_addr (su NODE_ID).';

-- Perfiles del catalogo para LoRaWAN. Lo que cambia entre ellos es QUIEN
-- decodifica el payload (server/lorawan.js):
--
--  · lorawan-objeto: el servidor de red, con el codec del dispositivo (el
--    repositorio de dispositivos de TTN trae miles). La plataforma toma los
--    valores ya decodificados (object / decoded_payload). Es lo que sirve
--    para un sensor comercial sin escribir nada.
--  · lorawan-datacore: la plataforma, con el formato de canales de nuestro
--    firmware ([flags][canal][tipo][valor]...), para nodos propios que salgan
--    por LoRaWAN en vez de por la malla.
INSERT INTO device_profiles (tenant_id, slug, name, decoder, capabilities, metrics,
                             offline_after_ms)
VALUES
(NULL, 'lorawan-objeto', 'Sensor LoRaWAN (decodifica el servidor de red)', 'lorawan-objeto',
 '["telemetry","lorawan"]'::jsonb, '{}'::jsonb, 7200000),
(NULL, 'lorawan-datacore', 'Nodo LoRaWAN con canales del firmware propio', 'lorawan-datacore',
 '["telemetry","lorawan"]'::jsonb, '{}'::jsonb, 7200000);
