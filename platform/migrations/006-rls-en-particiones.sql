-- =====================================================================
-- 006 · Row Level Security en las PARTICIONES de telemetría
--
-- EL FALLO QUE ARREGLA, Y POR QUÉ NO SE VEÍA
--
-- `CREATE TABLE ... PARTITION OF ...` **no hereda** el ENABLE/FORCE ROW
-- LEVEL SECURITY del padre ni sus políticas. Y en PostgreSQL las políticas
-- del padre solo se aplican cuando la tabla se consulta A TRAVÉS del padre:
-- si alguien consulta una partición por su nombre, manda la RLS de esa
-- partición, que no tenía ninguna.
--
-- Resultado medido en esta base antes de esta migración:
--
--   SELECT count(*) FROM telemetry_samples             -> 0   (protegido)
--   SELECT count(*) FROM telemetry_samples_202608      -> 18  (TODOS los
--                                                              clientes)
--
-- O sea que la telemetría de cualquier cliente era legible sin contexto de
-- tenant con solo nombrar la partición. La migración 001 particionó la tabla
-- y activó RLS sobre el padre creyendo que con eso quedaba cubierta.
--
-- Y no se veía por dos motivos que también se corrigen:
--   · `pg.js` comprobaba el aislamiento sondeando el PADRE, que sí estaba
--     protegido.
--   · `crear_particiones_mes()` creaba cada partición nueva sin RLS, así que
--     el agujero se reabría solo cada mes aunque se hubiera tapado a mano.
--
-- Nadie del código de aplicación consulta una partición por su nombre, así
-- que no hay indicio de que se haya explotado; pero una inyección SQL o
-- cualquier consulta de diagnóstico futura la habría encontrado, y el
-- aislamiento entre clientes no puede depender de que a nadie se le ocurra.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Las particiones que ya existen
-- ---------------------------------------------------------------------
DO $$
DECLARE p record;
BEGIN
  FOR p IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_inherits i ON i.inhrelid = c.oid
      JOIN pg_class padre ON padre.oid = i.inhparent
     WHERE padre.relname = 'telemetry_samples'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', p.relname);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', p.relname);
    IF NOT EXISTS (SELECT 1 FROM pg_policy pol
                    WHERE pol.polrelid = p.relname::regclass) THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I USING (tenant_id = app_tenant()) '
        'WITH CHECK (tenant_id = app_tenant())', p.relname || '_tenant', p.relname);
    END IF;
    RAISE NOTICE 'RLS aplicado a la particion %', p.relname;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------
-- 2. Y las que se creen en el futuro.
--
-- Se reemplaza la función de la migración 001 para que toda partición nazca
-- protegida. Si no, tools/retencion.js reabre el agujero cada mes al crear
-- la partición del mes siguiente, y esta migración habría sido un parche de
-- un solo uso.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crear_particiones_mes(tabla text, desde date, meses int)
RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  i int;
  ini date;
  fin date;
  nombre text;
  creadas int := 0;
BEGIN
  FOR i IN 0 .. meses - 1 LOOP
    ini := date_trunc('month', desde)::date + (i || ' months')::interval;
    fin := ini + interval '1 month';
    nombre := format('%s_%s', tabla, to_char(ini, 'YYYYMM'));
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = nombre) THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
                     nombre, tabla, ini, fin);
      -- Una particion NO hereda la RLS del padre, y consultada por su nombre
      -- manda la suya. Sin estas tres lineas, cada mes nuevo es una tabla
      -- con la telemetria de todos los clientes legible sin contexto.
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', nombre);
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', nombre);
      EXECUTE format(
        'CREATE POLICY %I ON %I USING (tenant_id = app_tenant()) '
        'WITH CHECK (tenant_id = app_tenant())', nombre || '_tenant', nombre);
      creadas := creadas + 1;
    END IF;
  END LOOP;
  RETURN creadas;
END $$;

COMMENT ON FUNCTION crear_particiones_mes(text, date, int) IS
  'Crea particiones mensuales que falten, CADA UNA con su RLS: una particion no hereda '
  'la del padre y consultada por su nombre manda la suya. Idempotente. tools/retencion.js.';

-- ---------------------------------------------------------------------
-- 3. Comprobación dentro de la propia migración.
--
-- Si al terminar queda una sola partición sin RLS, la migración falla y no
-- se aplica: una migración de seguridad que se cree aplicada sin haber
-- surtido efecto es peor que no tenerla.
-- ---------------------------------------------------------------------
DO $$
DECLARE sin_rls int;
BEGIN
  SELECT count(*) INTO sin_rls
    FROM pg_class c
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class padre ON padre.oid = i.inhparent
   WHERE padre.relname = 'telemetry_samples'
     AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
          OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid));
  IF sin_rls > 0 THEN
    RAISE EXCEPTION '% particion(es) siguen sin RLS completo: abortado', sin_rls;
  END IF;
END $$;
