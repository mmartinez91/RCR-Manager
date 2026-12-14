-- =====================================================================
-- 007 · El SITIO pasa a ser el ámbito, y plantillas de sitio
--
-- QUÉ CAMBIA
--
-- `sites` existía desde la migración 001 y era casi decorativa: la única
-- referencia era `networks.site_id`, NULLABLE y `ON DELETE SET NULL`. Se
-- podía tener una red sin emplazamiento y el panel no sabía qué monte
-- cubría.
--
-- A partir de aquí el sitio es el ámbito de navegación, como en UniFi: se
-- elige un sitio y el mapa, los nodos y los ajustes cuelgan de él. Eso
-- exige tres cosas:
--
--   1. Un SLUG, porque el sitio pasa a estar en la URL (#/s/<sitio>/...) y
--      un uuid en la barra de direcciones no lo comparte nadie.
--   2. Que toda red TENGA sitio. Si una red pudiera no tenerlo, habría
--      nodos que no aparecen bajo ningún sitio y por tanto invisibles en
--      una interfaz que navega por sitios: postes que existen, emiten y no
--      salen en ninguna pantalla.
--   3. Un CENTRO DE MAPA por sitio. Hoy `public/js/dashboard.js` abre el
--      mapa en unas coordenadas fijas de Collserola: cualquier cliente que
--      no esté en Barcelona ve el mar hasta que arrastra.
--
-- LO QUE NO CAMBIA, Y ES DELIBERADO
--
--   · El aislamiento sigue siendo el CLIENTE. Row Level Security filtra por
--     tenant_id y nada más: el sitio es ámbito de aplicación, no frontera
--     de seguridad. Meterlo en RLS obligaría a un segundo `set_config` por
--     petición y a que cada consulta supiera de sitios, y no compra nada
--     mientras todos los usuarios de un cliente puedan ver todos sus
--     sitios. El día que un cliente subcontrate la vigilancia de un monte a
--     un tercero, esa decisión se revisa; hoy sería complejidad sin dueño.
--   · El ámbito de unicidad del NODE_ID sigue siendo la RED, porque eso
--     viene del firmware (`node_addr` UNIQUE por `network_id`) y no se
--     puede cambiar desde aquí.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. El sitio, completo
-- ---------------------------------------------------------------------
ALTER TABLE sites ADD COLUMN IF NOT EXISTS slug text;
ALTER TABLE sites ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;
-- Centro y zoom del mapa de este sitio. NULL = se calcula encuadrando sus
-- nodos, que es lo correcto en cuanto hay alguno con posición.
ALTER TABLE sites ADD COLUMN IF NOT EXISTS map_lat  double precision
  CHECK (map_lat IS NULL OR map_lat BETWEEN -90 AND 90);
ALTER TABLE sites ADD COLUMN IF NOT EXISTS map_lon  double precision
  CHECK (map_lon IS NULL OR map_lon BETWEEN -180 AND 180);
ALTER TABLE sites ADD COLUMN IF NOT EXISTS map_zoom integer
  CHECK (map_zoom IS NULL OR map_zoom BETWEEN 1 AND 19);
ALTER TABLE sites ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Slug a partir del nombre, sin acentos y sin colisiones. Se hace en la
-- migración y no en el código para que ninguna fila quede sin slug: la
-- columna pasa a NOT NULL al final de este bloque.
DO $$
DECLARE
  s record;
  base text;
  cand text;
  i int;
BEGIN
  FOR s IN SELECT id, tenant_id, name FROM sites WHERE slug IS NULL LOOP
    base := lower(translate(s.name,
      'ÁÀÄÂÃÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇáàäâãéèëêíìïîóòöôõúùüûñç',
      'AAAAAEEEEIIIIOOOOOUUUUNCaaaaaeeeeiiiiooooouuuunc'));
    base := regexp_replace(base, '[^a-z0-9]+', '-', 'g');
    base := trim(both '-' from base);
    IF base = '' OR base IS NULL THEN base := 'sitio'; END IF;
    base := left(base, 38);
    cand := base;
    i := 2;
    WHILE EXISTS (SELECT 1 FROM sites x
                   WHERE x.tenant_id = s.tenant_id AND x.slug = cand) LOOP
      cand := left(base, 34) || '-' || i;
      i := i + 1;
    END LOOP;
    UPDATE sites SET slug = cand WHERE id = s.id;
  END LOOP;
END $$;

ALTER TABLE sites ALTER COLUMN slug SET NOT NULL;
ALTER TABLE sites ADD CONSTRAINT sites_slug_valido
  CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,38}$');
CREATE UNIQUE INDEX IF NOT EXISTS sites_tenant_slug ON sites (tenant_id, slug);
-- Necesario para que networks pueda declarar la FK COMPUESTA (tenant_id,
-- site_id): así el motor impide que una red cuelgue del sitio de otro
-- cliente, que es exactamente la clase de fila que produce el fallo
-- silencioso de geolocalización.
CREATE UNIQUE INDEX IF NOT EXISTS sites_tenant_id_id ON sites (tenant_id, id);

COMMENT ON COLUMN sites.slug IS
  'Identificador del sitio en la URL del panel (#/s/<slug>/...). Único por cliente.';
COMMENT ON COLUMN sites.settings IS
  'Ajustes del emplazamiento. Se heredan hacia abajo: cliente -> SITIO -> red -> perfil.';

-- ---------------------------------------------------------------------
-- 2. Toda red tiene sitio
--
-- Antes de poner NOT NULL hay que darle uno a las que no lo tengan. Se crea
-- un emplazamiento por cliente afectado en lugar de inventar uno por red:
-- un cliente al que nadie le puso emplazamiento tiene UNO, no cinco.
-- ---------------------------------------------------------------------
DO $$
DECLARE
  t record;
  sitio uuid;
  cand text;
  i int;
BEGIN
  FOR t IN SELECT DISTINCT tenant_id FROM networks WHERE site_id IS NULL LOOP
    cand := 'principal';
    i := 2;
    WHILE EXISTS (SELECT 1 FROM sites x WHERE x.tenant_id = t.tenant_id AND x.slug = cand) LOOP
      cand := 'principal-' || i;
      i := i + 1;
    END LOOP;
    INSERT INTO sites (tenant_id, slug, name, notes)
    VALUES (t.tenant_id, cand, 'Emplazamiento principal',
            'Creado por la migracion 007: estas redes no tenian emplazamiento y ahora '
            || 'el sitio es el ambito de navegacion del panel.')
    RETURNING id INTO sitio;
    UPDATE networks SET site_id = sitio WHERE tenant_id = t.tenant_id AND site_id IS NULL;
    RAISE NOTICE 'cliente %: creado el sitio % para sus redes sin emplazamiento',
                 t.tenant_id, cand;
  END LOOP;
END $$;

ALTER TABLE networks ALTER COLUMN site_id SET NOT NULL;

-- La FK pasa de simple con SET NULL a COMPUESTA con RESTRICT:
--   · compuesta, para que el motor garantice que el sitio es del mismo cliente
--   · RESTRICT, porque con site_id NOT NULL un ON DELETE SET NULL ya no puede
--     cumplirse: borrar un sitio con redes tiene que fallar, y la ruta de
--     borrado ya lo comprueba antes (server/gestion.js)
ALTER TABLE networks DROP CONSTRAINT IF EXISTS networks_site_id_fkey;
ALTER TABLE networks ADD CONSTRAINT networks_site_fk
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS networks_site_idx ON networks (tenant_id, site_id);

-- ---------------------------------------------------------------------
-- 3. Plantillas de sitio (andamio)
--
-- Una plantilla describe cómo se monta un emplazamiento típico: sus redes,
-- sus nodos planificados con papel y cámaras, y los ajustes del sitio. Se
-- aplica UNA VEZ al crear el sitio y ahí acaba su relación: el sitio queda
-- independiente y nadie le cambia un umbral desde fuera.
--
-- Se guarda de qué plantilla salió sólo para poder responder "de dónde vino
-- esto", no para propagar nada. Es traza, no vínculo: si la plantilla se
-- borra, el sitio no se entera.
--
-- LO QUE UNA PLANTILLA NO PUEDE TRAER, y por qué:
--   · clave de malla ni códigos de emparejamiento — viven en el flasher, y
--     de la clave se deriva el código que abre los postes
--   · tokens de ingesta — se emiten por red y se enseñan una vez
--   · calibración real de cámaras (azimut, tilt) — se levanta en el poste;
--     una plantilla sólo crea los HUECOS, sin calibrar
--   · posiciones GPS — una coordenada de plantilla es una coordenada
--     inventada, y es el vértice desde el que se proyectan los incendios
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS site_templates (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL = plantilla del catálogo del proveedor, visible para todos los
  -- clientes. Con tenant_id, plantilla propia de un cliente.
  tenant_id   uuid        REFERENCES tenants(id) ON DELETE CASCADE,
  slug        text        NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,38}$'),
  name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text,
  -- El plano de lo que se va a crear. Se valida en la aplicación al
  -- aplicarla (server/plantillas.js), no aquí: un CHECK de jsonb no puede
  -- comprobar que un perfil de dispositivo exista.
  blueprint   jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid        REFERENCES users(id) ON DELETE SET NULL,
  archived_at timestamptz
);

-- Un slug por ámbito: único entre las del catálogo y único dentro de cada
-- cliente. Dos índices parciales porque en SQL un UNIQUE con NULL no
-- restringe: todos los NULL son distintos entre sí.
CREATE UNIQUE INDEX IF NOT EXISTS site_templates_catalogo
  ON site_templates (slug) WHERE tenant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS site_templates_propias
  ON site_templates (tenant_id, slug) WHERE tenant_id IS NOT NULL;

-- Traza, no vínculo. Sin FK a propósito: si alguien borra la plantilla, el
-- sitio no puede quedarse a medias ni desaparecer con ella.
ALTER TABLE sites ADD COLUMN IF NOT EXISTS created_from_template text;
ALTER TABLE sites ADD COLUMN IF NOT EXISTS created_from_template_at timestamptz;

COMMENT ON TABLE site_templates IS
  'Plantillas de emplazamiento. ANDAMIO: se aplican una vez al crear el sitio y no '
  'mantienen vinculo. sites.created_from_template guarda de cual salio, como traza.';

-- El mismo patrón que device_profiles: el catálogo lo ve todo el mundo, lo
-- propio sólo su dueño, y escribir sólo lo propio.
ALTER TABLE site_templates ENABLE ROW LEVEL SECURITY;
CREATE POLICY site_templates_lectura ON site_templates FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_tenant());
CREATE POLICY site_templates_escritura ON site_templates FOR ALL
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

DO $$
DECLARE rol text := 'rcr_app';
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = rol) THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON site_templates TO %I', rol);
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 4. Catálogo inicial: la forma real de los despliegues de este proyecto
--
-- No se inventan plantillas de relleno. Estas dos son la PoC de Collserola
-- y su versión mínima, que es lo que se ha desplegado de verdad.
-- ---------------------------------------------------------------------
INSERT INTO site_templates (tenant_id, slug, name, description, blueprint)
VALUES
(NULL, 'monte-6-nodos', 'Monte con 6 nodos (la PoC)',
 'Tres postes de cámara térmica con cobertura 360, un repetidor en punto alto y dos '
 'routers con salida a internet. Es la forma del despliegue de Collserola.',
 '{
    "siteSettings": { "offline_after_ms": 900000 },
    "networks": [{
      "slug": "red-1", "name": "Red 1", "kind": "rcr-mesh",
      "protocolVersion": 3, "region": "EU868",
      "nodes": [
        { "nodeAddr": 1, "name": "Poste 1", "role": "sensor",   "profile": "rcr-camara-termica", "cameras": 4 },
        { "nodeAddr": 2, "name": "Poste 2", "role": "sensor",   "profile": "rcr-camara-termica", "cameras": 4 },
        { "nodeAddr": 3, "name": "Poste 3", "role": "sensor",   "profile": "rcr-camara-termica", "cameras": 4 },
        { "nodeAddr": 4, "name": "Repetidor", "role": "repeater", "profile": "rcr-repetidor",    "cameras": 0 },
        { "nodeAddr": 5, "name": "Router 1", "role": "router",   "profile": "rcr-router",        "cameras": 0 },
        { "nodeAddr": 6, "name": "Router 2 (respaldo)", "role": "router", "profile": "rcr-router", "cameras": 0 }
      ]
    }]
  }'::jsonb),
(NULL, 'monte-minimo', 'Monte mínimo (1 poste + 1 router)',
 'Lo menos que detecta y sube: un poste con cobertura 360 y un router. Sin repetidor y '
 'sin router de respaldo, así que una avería del router deja el monte mudo.',
 '{
    "siteSettings": { "offline_after_ms": 900000 },
    "networks": [{
      "slug": "red-1", "name": "Red 1", "kind": "rcr-mesh",
      "protocolVersion": 3, "region": "EU868",
      "nodes": [
        { "nodeAddr": 1, "name": "Poste 1", "role": "sensor", "profile": "rcr-camara-termica", "cameras": 4 },
        { "nodeAddr": 5, "name": "Router 1", "role": "router", "profile": "rcr-router",        "cameras": 0 }
      ]
    }]
  }'::jsonb)
ON CONFLICT DO NOTHING;
