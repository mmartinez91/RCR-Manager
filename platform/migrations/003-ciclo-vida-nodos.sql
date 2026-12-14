-- =====================================================================
-- 003 · Ciclo de vida del nodo: planificado → activo
--
-- Hasta ahora un nodo solo existia si hablaba (o si lo subia la app de
-- campo), asi que no se podia planificar un despliegue desde la oficina. Y
-- al crearlo el panel lo pintaria en gris igual que uno instalado que se ha
-- caido, que es una confusion cara: para quien esta de guardia, "este poste
-- todavia no esta puesto" y "este poste ha dejado de responder" son dos
-- cosas completamente distintas.
--
-- Se anade el estado 'planned' y la fecha en la que el nodo hablo por
-- primera vez. La ingesta hace el cambio de estado sola: el primer mensaje
-- de un nodo planificado lo activa (server/ingest.js).
-- =====================================================================

ALTER TABLE nodes DROP CONSTRAINT IF EXISTS nodes_status_check;
ALTER TABLE nodes ADD CONSTRAINT nodes_status_check
  CHECK (status IN ('planned', 'active', 'maintenance', 'retired'));

-- Cuando se le oyo por primera vez. NULL = planificado y aun mudo.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS activated_at timestamptz;

-- Los nodos que ya existen han hablado (o vienen de una instalacion real
-- importada), asi que se sellan como activados en su fecha de alta. Sin
-- esto quedarian como "activos que nunca hablaron", que no es cierto.
UPDATE nodes SET activated_at = created_at
 WHERE status = 'active' AND activated_at IS NULL;

-- Un nodo nuevo nace PLANIFICADO. El que lo crea —el panel o la app de
-- campo— no puede saber si la malla ya lo oye; eso lo decide el primer
-- mensaje, que es el unico hecho comprobable.
ALTER TABLE nodes ALTER COLUMN status SET DEFAULT 'planned';

COMMENT ON COLUMN nodes.status IS
  'Ciclo de vida: planned (dado de alta, aun no ha hablado) · active · maintenance · '
  'retired. NO es la salud del nodo: un nodo active puede estar sin contacto, y el '
  'panel lo distingue de uno que todavia no se ha instalado.';

-- El panel lista los nodos de una red por estado constantemente.
CREATE INDEX IF NOT EXISTS nodes_estado_idx ON nodes (tenant_id, status);

-- Nota libre de la red: por que existe, quien la instalo, a que se conecta.
-- El campo settings es jsonb para configuracion, no para prosa.
ALTER TABLE networks ADD COLUMN IF NOT EXISTS notes text;

-- ---------------------------------------------------------------------
-- Trazabilidad del paquete de provision.
--
-- El paquete lleva los tokens de ingesta en claro (es su razon de ser: hay
-- que provisionarlos en los routers). O sea que es el fichero mas sensible
-- que sale de la plataforma. Se registra CADA generacion: quien, cuando y
-- para que red. Sin esto, un paquete encontrado en un disco no se puede
-- atribuir a nadie ni saber si sigue siendo valido.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS provision_packages (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid        NOT NULL,
  network_id   uuid        NOT NULL,
  generado_en  timestamptz NOT NULL DEFAULT now(),
  generado_por uuid        REFERENCES users(id) ON DELETE SET NULL,
  ip           text,
  -- Cuantos nodos y cuantas credenciales llevaba, para poder decir si un
  -- paquete viejo esta desfasado sin volver a generarlo.
  nodos        integer     NOT NULL DEFAULT 0,
  credenciales integer     NOT NULL DEFAULT 0,
  -- Huella del contenido: permite comprobar si dos paquetes son el mismo
  -- sin guardar el paquete (que llevaria los tokens).
  huella       text,
  FOREIGN KEY (tenant_id, network_id) REFERENCES networks (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS provision_packages_idx
  ON provision_packages (tenant_id, network_id, generado_en DESC);

ALTER TABLE provision_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE provision_packages FORCE ROW LEVEL SECURITY;
CREATE POLICY provision_packages_tenant ON provision_packages
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

DO $$
DECLARE rol text := 'rcr_app';
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON provision_packages TO %I', rol);
  END IF;
END $$;
