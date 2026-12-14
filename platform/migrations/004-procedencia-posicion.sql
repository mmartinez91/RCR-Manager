-- =====================================================================
-- 004 · Procedencia de la posicion de un nodo
--
-- LA POSICION VIVE EN DOS SITIOS Y NO SON SIMETRICOS.
--
-- La plataforma proyecta el foco del incendio desde SU copia (server/geo.js:
-- destinationPoint(node.lat, node.lon, ...)). El nodo guarda la suya en
-- flash. Hasta aqui, editar la de la plataforma parece inofensivo: para
-- calcular no hace falta que coincidan.
--
-- No lo es, y el motivo es que LA COPIA DE LA PLATAFORMA SE REVIERTE SOLA.
-- La app de campo sube por PUT /api/nodes/:id "lo que el nodo dice tener
-- despues de releerlo" (docs/config-link.md), y ese PUT hace un UPDATE ciego
-- de lat/lon: sin version, sin sello de origen y sin comparar quien escribio
-- antes. O sea que la proxima vez que un tecnico toque ese poste con la app,
-- la posicion editada en el panel desaparece y el foco vuelve a proyectarse
-- desde la vieja. Sin error, sin aviso y sin que nadie mire.
--
-- Estas columnas no impiden el pisotón —eso exigiria cambiar el contrato de
-- la app, que lleva otra sesion— pero lo hacen VISIBLE: quien escribio la
-- posicion, cuando y desde donde. Con eso el panel puede avisar de que una
-- edicion hecha en la oficina esta pendiente de llevar al monte, y de que la
-- ficha y el hierro no dicen lo mismo.
-- =====================================================================

ALTER TABLE nodes ADD COLUMN IF NOT EXISTS position_source text
  CHECK (position_source IS NULL OR position_source IN ('nodo', 'panel', 'import'));
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS position_set_at timestamptz;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS position_set_by uuid
  REFERENCES users(id) ON DELETE SET NULL;

COMMENT ON COLUMN nodes.position_source IS
  'Quien escribio lat/lon la ultima vez. "nodo" = la subio la app de campo tras releer el '
  'hierro (es la buena). "panel" = la edito alguien desde el navegador y el nodo NO lo sabe: '
  'la proxima sincronizacion de la app la revertira. "import" = vino de una base antigua.';

-- Lo que ya hay viene de la importacion o del PUT de la app; en ninguno de
-- los dos casos lo escribio el panel, que hasta ahora no podia.
UPDATE nodes SET position_source = 'import', position_set_at = created_at
 WHERE lat IS NOT NULL AND position_source IS NULL;

-- El motivo por el que se movio un poste. Se pide al reposicionar desde el
-- panel: mover un poste sube calib_version de TODAS sus camaras y con eso
-- marca como incomparable todo su historico de estimaciones, asi que tiene
-- que quedar escrito POR QUE.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS position_note text;

CREATE INDEX IF NOT EXISTS nodes_posicion_panel_idx ON nodes (tenant_id)
  WHERE position_source = 'panel';
