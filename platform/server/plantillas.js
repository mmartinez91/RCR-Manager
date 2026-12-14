'use strict';
// =====================================================================
// Plantillas de emplazamiento: el ANDAMIO.
//
// Una plantilla describe cómo se monta un sitio típico —sus redes y sus
// nodos con papel, perfil y huecos de cámara— y se aplica UNA VEZ al crear
// el emplazamiento. A partir de ahí el sitio es independiente: nadie le
// cambia un umbral desde fuera porque alguien editó la plantilla.
//
// Es andamio y no vínculo a propósito. Con vínculo, editar una plantilla
// propagaría el cambio a los sitios que la usan, y en este producto eso
// significa pisar en silencio el umbral que alguien ajustó a mano en un
// monte concreto porque allí las baterías aguantan menos. `sites.
// created_from_template` guarda de cuál salió, pero es traza: si la
// plantilla se borra, el sitio no se entera.
//
// LO QUE UNA PLANTILLA NO PUEDE TRAER, Y POR QUÉ
//
//   · La CLAVE DE MALLA. Vive en el flasher y de ella se deriva por
//     AES-CMAC el código de emparejamiento que abre los postes.
//   · TOKENS DE INGESTA. Se emiten por red, se enseñan una vez y se
//     guardan hasheados. Una plantilla con un token dentro sería una
//     credencial reutilizable en varios clientes.
//   · CALIBRACIÓN REAL de cámaras (azimut, tilt). Se levanta delante del
//     poste. La plantilla crea los HUECOS, sin calibrar, y el panel los
//     marca: una cámara con calibración inventada y aspecto de calibrada
//     sitúa fuegos donde no están.
//   · POSICIONES GPS. Una coordenada de plantilla es una coordenada
//     inventada, y es el vértice desde el que se proyectan los incendios.
//     Los nodos nacen sin posición y la sube la app desde el monte.
// =====================================================================
const V = require('./validacion');

const ROLES = ['sensor', 'repeater', 'router'];
const CAM_POR_DEFECTO = { fov_h: 37.5, fov_v: 28.1, res_x: 384, res_y: 288, tilt: 4 };
const AZIMUTS = [0, 90, 180, 270];

// ---------------------------------------------------------------------
// Validación del plano.
//
// Se valida ANTES de escribir nada: aplicar media plantilla deja un sitio a
// medio montar que hay que arreglar a mano, y peor, con números de nodo ya
// ocupados que no se sabe si son de la plantilla o de alguien.
// ---------------------------------------------------------------------
function valida(blueprint) {
  const errores = [];
  const b = blueprint && typeof blueprint === 'object' ? blueprint : {};
  const redes = Array.isArray(b.networks) ? b.networks : [];

  if (!redes.length) errores.push('la plantilla no describe ninguna red');
  if (redes.length > 20) errores.push('demasiadas redes en una plantilla (max 20)');

  const slugsVistos = new Set();
  for (const [i, r] of redes.entries()) {
    const donde = `red ${i + 1}`;
    if (!V.slug(r.slug, 40)) { errores.push(`${donde}: slug invalido`); continue; }
    if (slugsVistos.has(r.slug)) errores.push(`${donde}: slug "${r.slug}" repetido`);
    slugsVistos.add(r.slug);
    if (!V.str(r.name, 120)) errores.push(`${donde}: falta el nombre`);
    if (r.kind && !['rcr-mesh', 'lorawan', 'generic'].includes(r.kind)) {
      errores.push(`${donde}: kind invalido`);
    }
    const nodos = Array.isArray(r.nodes) ? r.nodes : [];
    if (!nodos.length) errores.push(`${donde}: no describe ningun nodo`);
    if (nodos.length > 200) errores.push(`${donde}: demasiados nodos (max 200)`);

    const addrs = new Set();
    for (const n of nodos) {
      const addr = V.nodeAddr(n.nodeAddr);
      if (addr === null) { errores.push(`${donde}: nodeAddr invalido (${n.nodeAddr})`); continue; }
      if (addrs.has(addr)) errores.push(`${donde}: nodo ${addr} repetido en la plantilla`);
      addrs.add(addr);
      if (!ROLES.includes(n.role)) errores.push(`${donde}/nodo ${addr}: role invalido`);
      const cams = V.ent(n.cameras, 0, 4);
      if (n.cameras !== undefined && cams === null) {
        errores.push(`${donde}/nodo ${addr}: cameras fuera de rango (0..4)`);
      }
      // Lo que una plantilla NO puede traer se rechaza en voz alta, no se
      // ignora en silencio: si alguien lo puso, cree que va a surtir efecto.
      for (const prohibido of ['lat', 'lon', 'key', 'meshKey', 'ingestToken',
                               'azimuthDeg', 'tiltDeg']) {
        if (n[prohibido] !== undefined) {
          errores.push(`${donde}/nodo ${addr}: una plantilla no puede traer "${prohibido}"`);
        }
      }
    }
    for (const prohibido of ['key', 'meshKey', 'ingestToken', 'wifiPassword']) {
      if (r[prohibido] !== undefined) {
        errores.push(`${donde}: una plantilla no puede traer "${prohibido}"`);
      }
    }
  }

  if (b.siteSettings !== undefined &&
      (typeof b.siteSettings !== 'object' || Array.isArray(b.siteSettings))) {
    errores.push('siteSettings tiene que ser un objeto');
  }
  return errores;
}

// ---------------------------------------------------------------------
// Aplicación. Corre DENTRO de la transacción de quien llama (el `t` de
// pg.withTenant), así que o se monta el sitio entero o no se monta nada.
// ---------------------------------------------------------------------
async function aplica(t, { tenantId, sitio, slugPlantilla, userId }) {
  const plantilla = await t.one(
    `SELECT id, slug, name, blueprint, tenant_id FROM site_templates
      WHERE slug = $1 AND archived_at IS NULL
        AND (tenant_id IS NULL OR tenant_id = $2)
      ORDER BY tenant_id NULLS LAST LIMIT 1`,
    [slugPlantilla, tenantId]);
  if (!plantilla) {
    return { error: `no existe la plantilla "${slugPlantilla}"`, status: 404 };
  }

  const errores = valida(plantilla.blueprint);
  if (errores.length) {
    return { error: `la plantilla "${slugPlantilla}" no es aplicable: ` + errores.join('; '),
             status: 422 };
  }

  const b = plantilla.blueprint;
  const perfiles = new Map(
    (await t.all(
      `SELECT id, slug FROM device_profiles WHERE tenant_id IS NULL OR tenant_id = $1`,
      [tenantId])).map((p) => [p.slug, p.id]));

  const resumen = { redes: [], nodos: 0, camaras: 0, perfilesQueFaltan: [] };

  for (const r of b.networks) {
    // EL SLUG DE LA RED SE DERIVA DEL SITIO.
    //
    // `networks.slug` es único por CLIENTE, no por sitio (migración 001), así
    // que dos emplazamientos del mismo cliente no pueden tener los dos una
    // "red-1". Y aplicar la misma plantilla a cinco montes es justo el caso
    // de uso de una plantilla: si el slug se cogiera tal cual del plano, la
    // segunda aplicación fallaría siempre.
    //
    // Se prefija con el slug del sitio: "montseny-red-1". El NOMBRE visible
    // sigue siendo el del plano ("Red 1"), que es lo que lee una persona; el
    // slug es un identificador y prefijado dice además de qué monte es.
    const slugRed = `${sitio.slug}-${r.slug}`.slice(0, 40).replace(/-+$/, '');

    const choca = await t.one('SELECT slug FROM networks WHERE slug = $1', [slugRed]);
    if (choca) {
      return { error: `este cliente ya tiene una red "${slugRed}": la plantilla no se ` +
                      'aplica para no mezclar sus nodos con los que ya existen',
               status: 409 };
    }

    const red = await t.one(
      `INSERT INTO networks (tenant_id, site_id, slug, name, kind, protocol_version,
                             region, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, slug`,
      [tenantId, sitio.id, slugRed, r.name, r.kind || 'rcr-mesh',
       V.ent(r.protocolVersion, 1, 255) ?? 3, V.str(r.region, 20) || 'EU868',
       V.strOpcional(r.notes, 500)]);

    let nodosRed = 0;
    for (const n of r.nodes) {
      const addr = V.nodeAddr(n.nodeAddr);
      const perfilSlug = V.slug(n.profile, 60);
      let perfilId = null;
      if (perfilSlug) {
        perfilId = perfiles.get(perfilSlug) || null;
        if (!perfilId && !resumen.perfilesQueFaltan.includes(perfilSlug)) {
          // No es motivo para abortar: el nodo se crea sin perfil y el panel
          // lo marca. Abortar el andamio entero por un perfil que alguien
          // renombró sería peor que dejarlo señalado.
          resumen.perfilesQueFaltan.push(perfilSlug);
        }
      }
      // SIN lat/lon y en estado PLANIFICADO: pasa a activo con su primer
      // mensaje, que es el único hecho que demuestra que está instalado.
      const nodo = await t.one(
        `INSERT INTO nodes (tenant_id, network_id, node_addr, profile_id, name, role,
                            alt_m, tower_m, notes, status)
         VALUES ($1,$2,$3,$4,$5,$6,0,10,$7,'planned') RETURNING id`,
        [tenantId, red.id, addr, perfilId,
         V.str(n.name, 60) || `nodo-${addr}`, n.role, V.strOpcional(n.notes, 200)]);
      nodosRed++;
      resumen.nodos++;

      const cams = V.ent(n.cameras, 0, 4) || 0;
      for (let i = 0; i < cams; i++) {
        // calibrated_at en NULL: nadie las ha apuntado todavía y el panel lo
        // dice. Es la diferencia entre "hueco" y "dato".
        await t.query(
          `INSERT INTO cameras (tenant_id, node_id, camera_id, label, azimuth_deg, tilt_deg,
                                fov_h_deg, fov_v_deg, res_x, res_y, calib_version, calibrated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,NULL)`,
          [tenantId, nodo.id, i + 1, `Cam ${i + 1} (${AZIMUTS[i]}°)`, AZIMUTS[i],
           CAM_POR_DEFECTO.tilt, CAM_POR_DEFECTO.fov_h, CAM_POR_DEFECTO.fov_v,
           CAM_POR_DEFECTO.res_x, CAM_POR_DEFECTO.res_y]);
        resumen.camaras++;
      }
    }
    resumen.redes.push({ slug: red.slug, nodos: nodosRed });
  }

  // Ajustes del sitio: se fusionan sobre lo que hubiera.
  if (b.siteSettings && Object.keys(b.siteSettings).length) {
    await t.query(
      `UPDATE sites SET settings = settings || $2::jsonb WHERE id = $1`,
      [sitio.id, JSON.stringify(b.siteSettings)]);
  }

  await t.query(
    `UPDATE sites SET created_from_template = $2, created_from_template_at = now()
      WHERE id = $1`, [sitio.id, plantilla.slug]);

  const avisos = [
    `Creadas ${resumen.redes.length} red(es) (${resumen.redes.map((r) => r.slug).join(', ')}), ` +
    `${resumen.nodos} nodo(s) PLANIFICADOS y ` +
    `${resumen.camaras} hueco(s) de cámara SIN CALIBRAR.`,
    'Los nodos no tienen posición y las cámaras no tienen calibración real: las dos cosas ' +
    'se levantan delante del poste con la app de campo. Hasta entonces, la posición ' +
    'estimada del foco de este sitio no es de fiar.',
    'La plantilla no ha creado ninguna credencial de ingesta: sin ella ningún router ' +
    'puede subir. Emítela en Credenciales.',
  ];
  if (resumen.perfilesQueFaltan.length) {
    avisos.push(`Perfiles que la plantilla nombra y no existen: ` +
                `${resumen.perfilesQueFaltan.join(', ')}. Esos nodos se han creado SIN ` +
                'perfil: revisa su ficha.');
  }

  return { resumen, aviso: avisos.join(' ') };
}

module.exports = { aplica, valida, ROLES };
