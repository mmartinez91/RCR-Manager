'use strict';
// =====================================================================
// Paquete de provision: lo que la plataforma entrega al flasher para que
// pueda compilar y flashear los nodos de una red.
//
// QUE LLEVA Y QUE NO, Y POR QUE
//
// LLEVA la lista de nodos con su papel y sus camaras, la URL de ingesta del
// cliente y UN TOKEN DE INGESTA POR ROUTER. Los tokens son secretos y salen
// en claro —es su razon de ser: hay que escribirlos en el hierro—, asi que
// este es el fichero mas sensible que produce la plataforma. Cada generacion
// queda registrada en provision_packages con quien, cuando y desde donde.
//
// NO LLEVA la clave de malla, y eso es deliberado:
//
//   · De la clave se deriva por AES-CMAC el codigo de emparejamiento que el
//     tecnico teclea delante del poste (platform/flasher/server/pairing.js). Clave
//     comprometida = los postes de ese cliente se abren con el codigo
//     correcto por cualquiera que la tenga.
//   · La clave se genera y vive en el taller, en el flasher, que es una
//     herramienta local. Subirla a un servidor expuesto en Internet no
//     aporta nada —la plataforma no la necesita para nada— y anade un sitio
//     mas del que robarla.
//
// Al importar, el flasher genera la clave si la red es nueva y CONSERVA la
// que ya tuviera si la red ya existe. Esto ultimo importa: regenerarla al
// reimportar una lista de nodos actualizada invalidaria los codigos de
// emparejamiento de todos los postes ya instalados y obligaria a reflashear
// la red entera para anadir un nodo.
//
// Tampoco lleva credenciales WiFi ni de la camara: son del sitio, las pone
// quien instala, y no tienen por que pasar por la nube.
// =====================================================================
const crypto = require('crypto');
const pg = require('./pg');
const T = require('./tenants');

const ROL_A_FLASHER = { sensor: 'CAM', repeater: 'REP', router: 'RTR' };

function urlIngesta(slug) {
  const base = (process.env.PUBLIC_BASE_URL ||
                `http://localhost:${process.env.PORT || 8080}`).replace(/\/+$/, '');
  return `${base}/api/t/${slug}/ingest`;
}

// Genera el paquete de una red. Emite credenciales NUEVAS para cada router:
// los tokens estan hasheados en la base y no se pueden recuperar, asi que la
// unica forma de meterlos en un paquete es emitir otros.
//
// Las credenciales anteriores NO se revocan automaticamente, y es una
// decision: revocarlas dejaria sin subir AHORA MISMO a los routers que ya
// estan en el monte con el token viejo. Se listan las que quedan vivas para
// que se revoquen a mano cuando el nuevo firmware este puesto.
async function generar({ tenant, networkSlug, userId, ip }) {
  const datos = await pg.withTenant(tenant.id, async (t) => {
    const red = await t.one(
      `SELECT r.id, r.slug, r.name, r.kind, r.protocol_version, r.region, r.notes,
              s.name AS site
         FROM networks r LEFT JOIN sites s ON s.id = r.site_id
        WHERE r.slug = $1`, [networkSlug]);
    if (!red) return { error: 'red no encontrada' };

    const nodos = await t.all(
      `SELECT n.id, n.node_addr, n.name, n.role, n.status, n.notes,
              (SELECT count(*) FROM cameras c WHERE c.node_id = n.id)::int AS camaras
         FROM nodes n
        WHERE n.network_id = $1 AND n.status <> 'retired'
        ORDER BY n.node_addr`, [red.id]);
    if (!nodos.length) {
      return { error: 'esa red no tiene ningun nodo: dalos de alta antes de provisionar' };
    }
    const vivas = await t.all(
      `SELECT id, node_addr, label, token_prefix, created_at, last_used_at
         FROM ingest_credentials
        WHERE network_id = $1 AND revoked_at IS NULL ORDER BY node_addr, created_at`,
      [red.id]);
    return { red, nodos, vivas };
  }, { readOnly: true });

  if (datos.error) return { error: datos.error };
  const { red, nodos, vivas } = datos;

  // Un token por ROUTER: es el unico papel que sube a la plataforma. Con una
  // credencial por gateway, la credencial IDENTIFICA al emisor y la ingesta
  // puede exigir que el gatewayId del cuerpo coincida.
  const routers = nodos.filter((n) => n.role === 'router');
  const emitidas = [];
  for (const r of routers) {
    const c = await T.emitirCredencial({
      tenantId: tenant.id, networkId: red.id, nodeAddr: r.node_addr,
      label: `provision ${red.slug} · router ${r.node_addr}`, byUserId: userId,
    });
    emitidas.push({ nodeAddr: r.node_addr, id: c.id, token: c.token,
                    prefijo: c.token_prefix });
  }
  const tokenPorNodo = new Map(emitidas.map((e) => [e.nodeAddr, e.token]));

  const plantilla = {
    // Id estable: reimportar actualiza la misma plantilla del flasher en vez
    // de crear una nueva cada vez.
    id: `${tenant.slug}--${red.slug}`,
    name: `${tenant.name} · ${red.name}`,
    description: [red.site, red.notes].filter(Boolean).join(' · ') ||
                 `Red ${red.slug} de ${tenant.name}`,
    httpPostUrl: urlIngesta(tenant.slug),
    // Sin token de red: cada router lleva el suyo (ver nodes[].ingestToken).
    ingestToken: '',
    // Estos los rellena quien instala, en el taller. No pasan por la nube.
    wifiSsid: '',
    wifiPassword: '',
    mqttHost: '',
    mqttUser: '',
    mqttPassword: '',
    nodes: nodos.map((n) => ({
      id: n.node_addr,
      role: ROL_A_FLASHER[n.role] || 'CAM',
      cameras: n.role === 'sensor' ? Math.max(1, n.camaras) : 0,
      desc: n.name + (n.status === 'planned' ? ' (planificado)' : ''),
      // Token propio del router. El flasher lo prefiere sobre el de la
      // plantilla al generar node_config.h.
      ...(tokenPorNodo.has(n.node_addr)
        ? { ingestToken: tokenPorNodo.get(n.node_addr) } : {}),
    })),
  };

  const paquete = {
    paquete: 'rcr-provision',
    version: 1,
    meta: {
      tenant_id: tenant.id,
      tenant_slug: tenant.slug,
      tenant_name: tenant.name,
      network_slug: red.slug,
      network_name: red.name,
      network_kind: red.kind,
      protocol_version: red.protocol_version,
      region: red.region,
      generado_en: new Date().toISOString(),
      nodos: nodos.length,
      routers: routers.length,
    },
    aviso: 'CONTIENE TOKENS DE INGESTA EN CLARO. Es la llave para inyectar alarmas en ' +
           'este cliente: entregalo por un canal privado y borralo cuando los tokens ' +
           'esten cargados en los routers. NO contiene la clave de malla: esa nunca ' +
           'pasa por la plataforma, porque de ella se deriva el codigo que abre los postes.',
    templates: [plantilla],
    instrucciones: [
      // El flasher actual es de binario unico: solo compila y flashea el
      // entorno de fabrica, y la provision (tokens incluidos) se asigna por
      // NVS desde la app de campo. Este paquete queda como transporte de los
      // tokens y del inventario; el destino final de este flujo esta
      // pendiente de decidirse con el reparto app/plataforma.
      'ATENCION: el flasher actual NO importa este paquete (flashea un binario ' +
        'unico de fabrica). La provision del nodo, tokens incluidos, se asigna ' +
        'desde la app de campo.',
      'Guarda este fichero mientras haya routers sin provisionar: los tokens ' +
        'solo salen de la plataforma esta vez.',
      'El WiFi del router y las credenciales de la camara son del sitio y no ' +
        'pasan por la plataforma.',
      'Cada router recibe SU token, no uno compartido.',
    ],
  };

  // Huella del contenido sin los secretos: permite comparar dos paquetes sin
  // guardar ninguno.
  const huella = crypto.createHash('sha256')
    .update(JSON.stringify({ red: red.slug, nodos: plantilla.nodes.map((n) => [n.id, n.role, n.cameras]) }))
    .digest('hex').slice(0, 16);

  const registro = await pg.withTenant(tenant.id, (t) => t.one(
    `INSERT INTO provision_packages (tenant_id, network_id, generado_por, ip, nodos,
                                     credenciales, huella)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, generado_en`,
    [tenant.id, red.id, userId || null, ip || null, nodos.length, emitidas.length, huella]));

  paquete.meta.paquete_id = registro.id;
  paquete.meta.huella = huella;

  await T.auditPlataforma({
    event: 'paquete_provision_generado', tenantId: tenant.id, actorId: userId, ip,
    detail: { red: red.slug, paquete: registro.id, nodos: nodos.length,
              credenciales_emitidas: emitidas.map((e) => ({ nodeAddr: e.nodeAddr,
                                                            prefijo: e.prefijo })) },
  });

  return {
    paquete,
    // Para que el panel pueda avisar: estas credenciales seguian vivas ANTES
    // de generar el paquete, o sea que hay routers en el monte usandolas.
    credencialesAnteriores: vivas.map((v) => ({
      id: v.id, nodeAddr: v.node_addr, label: v.label, prefijo: v.token_prefix,
      creada: v.created_at, ultimoUso: v.last_used_at,
    })),
    sinRouters: routers.length === 0,
  };
}

module.exports = { generar, urlIngesta, ROL_A_FLASHER };
