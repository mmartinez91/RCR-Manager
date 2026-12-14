-- =====================================================================
-- 012 · Recomposicion de las tramas del tunel serie (MSG_SERIAL)
--
-- El firmware lleva por la malla las tramas de un puerto serie del nodo
-- (RS-485: la camara, mientras no tenga driver) partidas en fragmentos de
-- 41 bytes, hasta 7 (firmware include/serie_lora.h). El router no recompone
-- nada hacia la plataforma: sube cada fragmento por separado, en hex, como
-- cualquier otra trama. Y con dos routers, el mismo fragmento llega dos veces.
--
-- Esta tabla es el banco de trabajo de la recomposicion: una fila por
-- (nodo, puerto, seq) donde se van fusionando los fragmentos. Cuando estan
-- todos, la ingesta sella completed_at UNA vez -- con un UPDATE condicionado,
-- asi que dos routers a la vez no entregan la trama dos veces -- y copia la
-- trama a telemetry_samples, que es el historico.
--
-- seq es de 8 bits y vuelve a 0 tras 255 tramas del mismo nodo y puerto: la
-- misma fila se reutiliza. Por eso un fragmento que llega a una fila de mas
-- de 5 minutos, o con otro numero total de fragmentos, abre una trama NUEVA en
-- lugar de mezclarse con la vieja. El firmware da una trama por perdida a los
-- 60 s; 5 minutos dejan margen a los reintentos sin acercarse a dar la vuelta
-- al seq (harian falta 256 tramas en 5 minutos, imposible con el duty cycle).
-- =====================================================================

CREATE TABLE serial_frames (
  id            bigserial   PRIMARY KEY,
  tenant_id     uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  node_id       uuid        NOT NULL,
  port          smallint    NOT NULL CHECK (port BETWEEN 0 AND 255),
  seq           smallint    NOT NULL CHECK (seq BETWEEN 0 AND 255),
  total         smallint    NOT NULL CHECK (total BETWEEN 1 AND 15),
  -- {"0": "hex", "1": "hex", ...}: fusionar dos objetos es idempotente, que es
  -- justo lo que hace falta con dos routers y con los reenvios por acuse.
  fragments     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  -- Routers que han aportado algun fragmento: sirve para ver en el panel por
  -- donde entra un nodo y si algun fragmento solo llega por uno.
  gateways      integer[]   NOT NULL DEFAULT '{}',
  started_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  -- La trama recompuesta, solo cuando esta completa.
  data          bytea       CHECK (data IS NULL OR octet_length(data) <= 15 * 41),
  UNIQUE (node_id, port, seq),
  FOREIGN KEY (tenant_id, node_id) REFERENCES nodes(tenant_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE serial_frames IS
  'Recomposicion de tramas del tunel serie (MSG_SERIAL). Una fila por '
  '(nodo, puerto, seq), reutilizada cuando el seq da la vuelta. El historico '
  'de tramas completas vive en telemetry_samples (payload.kind = serie).';

-- "Tramas sin completar de este nodo": lo que el panel ensena como perdidas.
CREATE INDEX serial_frames_incompletas_idx
  ON serial_frames (tenant_id, node_id, started_at DESC) WHERE completed_at IS NULL;

ALTER TABLE serial_frames ENABLE ROW LEVEL SECURITY;
ALTER TABLE serial_frames FORCE ROW LEVEL SECURITY;
CREATE POLICY serial_frames_tenant ON serial_frames
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

DO $$
DECLARE rol text := current_setting('app.bootstrap_role', true);
BEGIN
  IF rol IS NULL OR rol = '' THEN rol := 'rcr_app'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    -- DELETE no hace falta: las filas se reutilizan, y el borrado de un nodo
    -- se las lleva en cascada.
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON serial_frames TO %I', rol);
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE serial_frames_id_seq TO %I', rol);
  ELSE
    RAISE NOTICE 'El rol de aplicacion % no existe: ejecuta tools/pg-bootstrap.js', rol;
  END IF;
END $$;
