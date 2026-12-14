-- =====================================================================
-- 010 · Perfil de despliegue y ciclo de vida del emplazamiento
--
-- La plataforma no se vende como un panel horizontal. Opera instalaciones
-- completas. El esquema debe poder distinguir un SaaS gestionado de una
-- instalacion on-premise y debe saber si un emplazamiento esta planificado,
-- en puesta en marcha, operativo o en mantenimiento.
-- =====================================================================

-- El perfil es una propiedad comercial/operativa del cliente y pertenece
-- al plano de control. No cambia el aislamiento ni crea otra arquitectura.
ALTER TABLE tenants ADD COLUMN deployment_profile text NOT NULL DEFAULT 'managed'
  CHECK (deployment_profile IN ('managed', 'on_premise'));

COMMENT ON COLUMN tenants.deployment_profile IS
  'managed = servicio operado por el operador de la plataforma; on_premise = misma '
  'plataforma desplegada en infraestructura del cliente.';

-- El sitio ya es la unidad de navegacion; ahora tambien es la unidad de
-- puesta en servicio. Se añade nullable para poder clasificar las filas
-- existentes con un hecho comprobable antes de exigir NOT NULL.
ALTER TABLE sites ADD COLUMN service_status text;
ALTER TABLE sites ADD COLUMN commissioned_at timestamptz;

-- Las tablas de tenant tienen FORCE RLS, incluido para el rol dueño. La
-- migracion fija el contexto cliente a cliente antes de tocar sus sitios.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    UPDATE sites s
       SET service_status = CASE
         WHEN s.archived_at IS NOT NULL THEN 'retired'
         WHEN EXISTS (
           SELECT 1 FROM networks nw
           JOIN nodes n ON n.network_id = nw.id
            WHERE nw.site_id = s.id AND n.status = 'active'
         ) THEN 'operational'
         ELSE 'planned'
       END
     WHERE s.tenant_id = t.id AND s.service_status IS NULL;
  END LOOP;
END $$;

ALTER TABLE sites ALTER COLUMN service_status SET DEFAULT 'planned';
ALTER TABLE sites ALTER COLUMN service_status SET NOT NULL;
ALTER TABLE sites ADD CONSTRAINT sites_service_status_valido
  CHECK (service_status IN
    ('planned', 'commissioning', 'operational', 'maintenance', 'retired'));

COMMENT ON COLUMN sites.service_status IS
  'Ciclo de vida de la instalacion: no confundir planned con una averia.';
COMMENT ON COLUMN sites.commissioned_at IS
  'Fecha real de aceptacion/puesta en servicio. NULL si no esta documentada; '
  'la migracion no inventa fechas para instalaciones existentes.';

