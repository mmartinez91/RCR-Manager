-- =====================================================================
-- 008 · Corregir dos afirmaciones falsas sobre el emplazamiento
--
-- Las migraciones aplicadas son inmutables (el migrador comprueba el hash),
-- así que un comentario equivocado en la 001 no se puede editar: se corrige
-- aquí, donde la base lo guarda y `\d+ networks` lo enseña.
--
-- No cambia ni una columna. Existe porque un comentario que miente es peor
-- que ninguno: alguien lo lee, lo cree y construye encima.
-- =====================================================================

-- MENTIRA 1. El comentario de migrations/001 dice que «una red puede cubrir
-- uno o varios» emplazamientos. Nunca fue verdad: `site_id` siempre fue un
-- FK único, o sea UN sitio por red.
--
-- Y se fija como restricción de producto, no como limitación pendiente: con
-- una relación N:M el emplazamiento de un NODO sería ambiguo, y con eso
-- desaparece la posibilidad de decir a qué sitio pertenece cada marcador del
-- mapa. Un ámbito de navegación ambiguo no es un ámbito: la regla de
-- desempate la acabaría ejecutando de cabeza el operador de guardia.
--
-- Si la malla de un cliente cubre físicamente dos fincas: o es un sitio con
-- un perímetro mayor, o son dos redes.
COMMENT ON COLUMN networks.site_id IS
  'UN emplazamiento por red (no es N:M y no va a serlo). El sitio de un NODO es '
  'derivado: se obtiene por su red. Los nodos cuelgan de la red porque ahi vive '
  'UNIQUE(network_id, node_addr), que es el ambito de unicidad del NODE_ID del firmware.';

-- MENTIRA 2. La ruta PATCH /api/sites se negaba a cambiar el slug «por lo
-- mismo que el de una red». No es lo mismo, y la diferencia importa:
--
--   · El slug de la RED no se puede cambiar porque viaja al hierro: va en la
--     URL de ingesta provisionada en los routers y en el identificador de la
--     plantilla del flasher. Cambiarlo deja a los nodos subiendo a una ruta
--     que ya no existe.
--   · El slug del SITIO no viaja a ningún sitio. Sólo está en la URL del
--     panel. Cambiarlo rompe enlaces guardados y nada más.
--
-- Copiar la regla de networks por imitación dejaba los emplazamientos
-- inmutables sin ningún motivo, y un cliente que se equivoca al teclear el
-- nombre del monte se queda con la errata para siempre.
COMMENT ON COLUMN sites.slug IS
  'Identificador del sitio en la URL del panel (#/...?site=<slug>). Unico por cliente. '
  'SE PUEDE CAMBIAR: no viaja a ningun hierro, a diferencia del slug de una red. Lo '
  'unico que rompe es un enlace guardado.';
