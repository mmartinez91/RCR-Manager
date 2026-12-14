-- =====================================================================
-- 011 · Que firmware lleva cada nodo, y desde cuando
--
-- Hasta ahora la plataforma no lo sabia y no podia saberlo: la telemetria de
-- uplink NO trae la version de firmware (ver server/decoders.js), y el nodo
-- solo la publica por el enlace de configuracion local, que es de la app de
-- campo. El flasher, desde el 31/08/2026, escribe un manifiesto por grabacion
-- (version, commit, sha256 del binario, puerto y fecha) en
-- platform/flasher/generated/manifests/ ... y ahi se quedaba, en el portatil
-- de quien flashea.
--
-- Por que hace falta guardarlo: el Reglamento de Ciberresiliencia obliga a
-- mantener el producto parcheado durante todo su ciclo de vida y a notificar
-- vulnerabilidades explotadas en 24 horas. Sin saber que binario lleva cada
-- poste no se puede responder a "¿que nodos hay que ir a actualizar?", que es
-- la primera pregunta cuando aparece un CVE. Y sin canal OTA, la respuesta se
-- traduce en desplazamientos: conviene que la lista sea exacta.
--
-- Esta tabla es un HISTORIAL, no un estado. El firmware actual de un nodo es
-- su fila mas reciente por flashed_at. Se guarda el historial porque "cuando
-- dejo de fallar" y "cuando se le puso esta version" son la misma pregunta
-- vista desde dos lados.
-- =====================================================================

CREATE TABLE node_firmware (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  node_id       uuid        NOT NULL,
  version       text        NOT NULL CHECK (length(version) BETWEEN 1 AND 40),
  -- El commit puede faltar: el flasher lo intenta con git y sigue adelante si
  -- no lo consigue, porque la evidencia principal es el sha256 del binario.
  commit_sha    text        CHECK (commit_sha IS NULL OR length(commit_sha) BETWEEN 7 AND 64),
  environment   text        CHECK (environment IS NULL OR length(environment) <= 60),
  -- Huella del binario que se grabo. Es lo que permite decir "estos catorce
  -- postes llevan EXACTAMENTE el mismo binario" sin fiarse del numero de
  -- version, que un despiste puede repetir entre dos compilaciones distintas.
  sha256        text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  binary_bytes  bigint      CHECK (binary_bytes IS NULL OR binary_bytes > 0),
  -- 'usb-serial' hoy. Existe la columna para el dia que haya OTA: entonces
  -- habra que distinguir lo que se grabo en mano de lo que viajo por radio.
  transport     text        NOT NULL DEFAULT 'usb-serial'
                             CHECK (length(transport) BETWEEN 1 AND 30),
  -- Puerto del taller (COM7, /dev/ttyUSB0). No identifica al nodo: es trazas
  -- del acto de grabar, y por eso la atribucion al nodo la hace una persona.
  port          text        CHECK (port IS NULL OR length(port) <= 120),
  flashed_at    timestamptz NOT NULL,
  -- De donde sale el dato. Importa para saber cuanto fiarse:
  --   flasher_manifest = manifiesto firmado por el propio flasher (sha256 del
  --                      binario incluido), atribuido a un nodo por una persona
  --   config_link      = el nodo lo declaro por su enlace de configuracion
  --                      (lo reportara la app de campo cuando se integre)
  --   manual           = lo escribio alguien a mano; vale, pero se dice
  source        text        NOT NULL
                             CHECK (source IN ('flasher_manifest', 'config_link', 'manual')),
  -- El manifiesto tal cual, para no perder campos que hoy no se modelan.
  manifest      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  notes         text        CHECK (notes IS NULL OR length(notes) <= 500),
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  recorded_by   uuid        REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (tenant_id, id),
  -- Reimportar el mismo manifiesto sobre el mismo nodo no crea otra fila: el
  -- flasher deja el fichero en disco y es normal que alguien lo pegue dos
  -- veces. Idempotente igual que la ingesta de eventos.
  UNIQUE (node_id, sha256, flashed_at),
  FOREIGN KEY (tenant_id, node_id) REFERENCES nodes(tenant_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE node_firmware IS
  'Historial de firmware por nodo. La fila mas reciente por flashed_at es lo '
  'que lleva el nodo hoy. Alimentado por el manifiesto del flasher; el enlace '
  'de configuracion y la carga manual son las otras dos procedencias posibles.';

-- La consulta que se hace siempre es "el ultimo de este nodo".
CREATE INDEX node_firmware_nodo_idx
  ON node_firmware (tenant_id, node_id, flashed_at DESC);
-- Y la que importa cuando sale un CVE: "quien lleva esta version / este binario".
CREATE INDEX node_firmware_version_idx ON node_firmware (tenant_id, version);
CREATE INDEX node_firmware_sha_idx ON node_firmware (tenant_id, sha256);

ALTER TABLE node_firmware ENABLE ROW LEVEL SECURITY;
ALTER TABLE node_firmware FORCE ROW LEVEL SECURITY;
CREATE POLICY node_firmware_tenant ON node_firmware
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

DO $$
DECLARE rol text := current_setting('app.bootstrap_role', true);
BEGIN
  IF rol IS NULL OR rol = '' THEN rol := 'rcr_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    -- Sin DELETE a proposito: el historial de que binario llevo un poste es
    -- evidencia de cumplimiento, no una nota que se pueda borrar. Si una fila
    -- se metio mal, se anota otra con la correccion y se explica en notes.
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON node_firmware TO %I', rol);
  ELSE
    RAISE NOTICE 'El rol de aplicacion % no existe: ejecuta tools/pg-bootstrap.js', rol;
  END IF;
END $$;
