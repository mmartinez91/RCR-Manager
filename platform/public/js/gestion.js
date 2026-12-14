'use strict';
// Envuelto en un IIFE: estos ficheros son scripts PLANOS y comparten el
// ambito global. Sin el cierre, los `const` destructurados de window.RCR
// (el, pide, esc...) colisionan entre ficheros y el segundo script muere
// con "Identifier has already been declared" antes de ejecutar nada.
(() => {

// =====================================================================
// Gestión del inventario: redes, nodos, credenciales y provisión.
//
// DOS COSAS QUE ESTA PANTALLA TIENE QUE DEJAR CLARAS SIEMPRE
//
//  1. Aquí se edita la FICHA, no el nodo. La plataforma no configura postes:
//     no guarda la clave de configuración del nodo ni tiene canal para
//     usarla. Lo que se toca aquí cambia lo que la plataforma CREE, y lo que
//     la plataforma cree es desde dónde proyecta los incendios. Por eso hay
//     un bloque de sólo lectura, con el motivo escrito al lado, para lo que
//     se fija al flashear.
//
//  2. El contenido de una seccion NO se repinta por reloj. El reloj de 5 s
//     es del armazon y toca solo el contador, la banda y el mapa: aqui un
//     refresco vaciaria un formulario a media escritura y cerraria solo el
//     dialogo del token de ingesta, que se enseña UNA vez. Las vistas se
//     recargan al entrar y tras cada escritura correcta (A.recarga()).
// =====================================================================

const { esc, fmtTime, fmtFecha, pide, puede, el, vaciar, UUID_RE,
        aviso, modal, cerrarModal, campo, valores, numero,
        tabla, etiqueta, bloque, nota,
        CICLO, ROL_NODO, ESTADO_EVENTO, TIPO_EVENTO } = window.RCR;

// El armazon (armazon.js) lleva la sesion, el emplazamiento activo, el rail
// y el reloj de vigilancia. Este fichero solo aporta SECCIONES: cada vista se
// registra abajo y el armazon la monta cuando el hash la pide.
const A = window.RCR.armazon;

let SESION = null;      // sesion activa; la rellena prepara() en cada montaje
let REDES = [];         // cache de redes, para los selectores
let CTX = null;         // contexto de la seccion activa (params, sitio, ...)

function prepara(ctx) {
  CTX = ctx;
  SESION = ctx.estado.sesion;
}


// =====================================================================
// Vista: REDES
// =====================================================================
async function vistaRedes() {
  // El emplazamiento activo filtra el INVENTARIO (A.qSitio pone ?site=).
  // Las alarmas no se filtran nunca: eso vive en el armazon y en el mapa.
  const [{ networks }, sitios, plantillas] = await Promise.all([
    pide('/api/networks' + A.qSitio()),
    pide('/api/sites').catch(() => ({ sites: [] })),
    puede(SESION.role, 'sitio.crear')
      ? pide('/api/templates').catch(() => ({ templates: [] }))
      : Promise.resolve({ templates: [] }),
  ]);
  REDES = networks;

  const filas = networks.map((r) => {
    const tr = el('tr', { clase: r.archived_at ? 'fila-apagada' : '' });
    tr.appendChild(el('td', {}, [
      el('code', { texto: r.slug }),
      r.archived_at ? etiqueta('archivada', 'dim') : null,
    ]));
    tr.appendChild(el('td', { texto: r.name }));
    tr.appendChild(el('td', { texto: r.site || '—' }));
    tr.appendChild(el('td', { texto: r.kind + (r.protocol_version ? ' v' + r.protocol_version : '') }));
    tr.appendChild(el('td', { clase: 'num' }, [
      el('span', { texto: String(r.nodes) }),
      r.planned ? el('small', { clase: 'ayuda', texto: ` (${r.planned} planificados)` }) : null,
    ]));
    tr.appendChild(el('td', { clase: 'num' }, [
      r.credentials
        ? el('span', { texto: String(r.credentials) })
        : etiqueta('sin credencial', 'alarm'),
    ]));

    const acciones = el('td', { clase: 'acciones' });
    acciones.appendChild(el('a', { clase: 'btn-mini',
      href: '#/nodos?red=' + encodeURIComponent(r.slug), texto: 'Nodos' }));
    if (puede(SESION.role, 'escrow.ver') && !r.archived_at) {
      acciones.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'custodia',
        dataSlug: r.slug, dataNombre: r.name, texto: 'Custodia' }));
    }
    if (puede(SESION.role, 'red.archivar')) {
      acciones.appendChild(el('button', {
        clase: 'btn-mini', dataAccion: r.archived_at ? 'desarchivar-red' : 'archivar-red',
        dataSlug: r.slug, dataNombre: r.name,
        texto: r.archived_at ? 'Desarchivar' : 'Archivar' }));
    }
    tr.appendChild(acciones);
    return tr;
  });

  const filasSitio = (sitios.sites || []).map((x) => {
    const tr = el('tr', { clase: x.archived_at ? 'fila-apagada' : '' });
    tr.appendChild(el('td', {}, [el('code', { texto: x.slug })]));
    tr.appendChild(el('td', { texto: x.name }));
    tr.appendChild(el('td', { clase: 'num', texto: String(x.networks) }));
    tr.appendChild(el('td', { clase: 'num' }, [
      el('span', { texto: String(x.nodes || 0) }),
      x.planned ? el('small', { clase: 'ayuda', texto: ` (${x.planned} planif.)` }) : null,
    ]));
    const serv = SERVICIO[x.service_status] || { texto: x.service_status, clase: 'dim' };
    tr.appendChild(el('td', {}, [
      etiqueta(serv.texto, serv.clase),
      x.commissioned_at
        ? el('small', { clase: 'ayuda', texto: 'desde ' + fmtFecha(x.commissioned_at) })
        : null,
    ]));
    tr.appendChild(el('td', {}, [
      x.created_from_template
        ? el('code', { texto: x.created_from_template })
        : el('span', { clase: 'dim', texto: '—' }),
    ]));
    const acc = el('td', { clase: 'acciones' });
    acc.appendChild(el('a', { clase: 'btn-mini',
      href: '#/nodos?site=' + encodeURIComponent(x.slug), texto: 'Ver' }));
    if (puede(SESION.role, 'sitio.editar')) {
      acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'servicio-sitio',
        dataSlug: x.slug, dataNombre: x.name, dataEstado: x.service_status,
        texto: 'Servicio' }));
    }
    if (puede(SESION.role, 'sitio.borrar') && !x.networks) {
      acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'borrar-sitio',
        dataSlug: x.slug, dataNombre: x.name, texto: 'Borrar' }));
    }
    tr.appendChild(acc);
    return tr;
  });

  const cuerpo = [
    bloque('Redes', [
      networks.length
        ? tabla(['Slug', 'Nombre', 'Emplazamiento', 'Tipo', 'Nodos', 'Credenciales', ''], filas)
        : nota('Este cliente todavía no tiene ninguna red. Créala aquí y luego da de ' +
               'alta sus nodos.', 'info'),
    ]),
  ];

  // Emplazamientos. Un sitio es el monte o la finca; una red puede cubrir
  // uno. Se podían elegir al crear una red pero no crear, así que el
  // desplegable sólo servía si alguien los había metido antes por la CLI.
  const hijosSitio = [
    (sitios.sites || []).length
      ? tabla(['Slug', 'Nombre', 'Redes', 'Nodos', 'Servicio', 'Plantilla', ''], filasSitio)
      : nota('Ningún emplazamiento todavía. El emplazamiento es el ámbito del panel: ' +
             'las redes y los nodos cuelgan de él.', 'info'),
    (sitios.sites || []).length
      ? nota('«Servicio» es el estado de la INSTALACIÓN, no de los postes: dice si está ' +
             'planificada, en puesta en marcha, operativa, en mantenimiento o retirada. ' +
             'Un emplazamiento planificado no es una avería, es trabajo pendiente; y un ' +
             'poste caído en un emplazamiento operativo sigue siendo una avería.', 'info')
      : null,
  ];
  if (puede(SESION.role, 'sitio.crear')) {
    const fs = el('form', { clase: 'form', id: 'form-sitio' });
    fs.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre', pista: 'Serra de Collserola' }));
    fs.appendChild(campo({ nombre: 'template', etiqueta: 'Plantilla (opcional)',
      tipo: 'select',
      opciones: [{ valor: '', texto: '(vacío: solo el emplazamiento)' }].concat(
        (plantillas.templates || []).filter((t) => t.aplicable).map((t) => ({
          valor: t.slug,
          texto: t.name + (t.del_catalogo ? '' : ' (propia)'),
        }))),
      ayuda: 'La plantilla monta el andamio de una vez: redes, nodos PLANIFICADOS y ' +
             'huecos de cámara sin calibrar. No trae posiciones, ni claves, ni tokens: ' +
             'eso se levanta delante del poste.' }));
    fs.appendChild(campo({ nombre: 'notes', etiqueta: 'Notas', tipo: 'textarea', filas: 2 }));
    fs.appendChild(el('button', { type: 'submit', clase: 'btn', texto: 'Crear emplazamiento' }));
    hijosSitio.push(fs);
  }
  cuerpo.push(bloque('Emplazamientos', hijosSitio));

  if (puede(SESION.role, 'red.crear')) {
    const form = el('form', { clase: 'form', id: 'form-red' });
    form.appendChild(campo({ nombre: 'slug', etiqueta: 'Slug', pista: 'red-1',
      ayuda: 'Minúsculas, dígitos y guiones. VA EN LA URL DE INGESTA que se provisiona ' +
             'en los routers, así que no se puede cambiar después: cambiarlo dejaría a ' +
             'los nodos subiendo a una ruta que ya no existe.' }));
    form.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre', pista: 'Monte Norte' }));
    form.appendChild(campo({ nombre: 'siteId', etiqueta: 'Emplazamiento', tipo: 'select',
      opciones: [{ valor: '', texto: '(ninguno)' }].concat(
        (sitios.sites || []).map((s) => ({ valor: s.id, texto: s.name }))) }));
    form.appendChild(campo({ nombre: 'kind', etiqueta: 'Tipo de red', tipo: 'select',
      valor: 'rcr-mesh',
      opciones: [{ valor: 'rcr-mesh', texto: 'Malla RCR (la de este proyecto)' },
                 { valor: 'lorawan', texto: 'LoRaWAN (servidor de red de terceros)' },
                 { valor: 'generic', texto: 'Genérica' }] }));
    form.appendChild(campo({ nombre: 'region', etiqueta: 'Región', valor: 'EU868' }));
    form.appendChild(campo({ nombre: 'notes', etiqueta: 'Notas', tipo: 'textarea' }));
    form.appendChild(el('button', { type: 'submit', clase: 'btn', texto: 'Crear red' }));

    cuerpo.push(bloque('Nueva red', [
      nota('Crear la red aquí NO configura ningún hardware. La red queda INERTE hasta ' +
           'que tenga al menos un router dado de alta y su credencial de ingesta ' +
           'provisionada en el hierro.', 'aviso'),
      form,
    ]));
  }

  pinta(cuerpo);

  const fSitio = document.getElementById('form-sitio');
  if (fSitio) {
    fSitio.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(fSitio);
      if (!v.name) return aviso('El nombre del emplazamiento es obligatorio.', 'error');
      try {
        const r = await pide('/api/sites', { cuerpo: {
          name: v.name, notes: v.notes || null, template: v.template || undefined } });
        // El aviso de la plantilla dice lo que falta (posiciones, calibracion,
        // credenciales): es largo a proposito y se deja el tiempo de leerlo.
        aviso(r.aviso || 'Emplazamiento creado.', r.aviso ? 'aviso' : 'ok');
        await A.cargaSitios();   // que el selector de la cabecera lo vea ya
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    });
  }

  const form = document.getElementById('form-red');
  if (form) {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(form);
      if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(v.slug)) {
        return aviso('Slug inválido: minúsculas, dígitos y guiones, empezando por letra o dígito.', 'error');
      }
      try {
        await pide('/api/networks', { cuerpo: {
          slug: v.slug, name: v.name, siteId: v.siteId || null,
          kind: v.kind, region: v.region, notes: v.notes || null,
        } });
        aviso(`Red "${v.slug}" creada. Ahora da de alta sus nodos y emite las credenciales.`);
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    });
  }
}

// =====================================================================
// Vista: NODOS
// =====================================================================
async function vistaNodos(params) {
  const [nodos, redes, rechazados] = await Promise.all([
    // El inventario respeta el emplazamiento activo; los RECHAZADOS no: un
    // poste que habla y estamos rechazando es camino de alarma, y tiene que
    // verse aunque estes mirando otro monte.
    pide('/api/nodes' + A.qSitio('all=1')),
    pide('/api/networks' + A.qSitio()),
    pide('/api/uplinks/rechazados?hours=24').catch(() => ({ resumen: [] })),
  ]);
  REDES = redes.networks;

  const filtroRed = params.get('red') || '';
  const filtroEstado = params.get('estado') || '';
  const busca = (params.get('q') || '').toLowerCase();

  const visibles = nodos.filter((n) => {
    if (filtroRed && n.network !== filtroRed) return false;
    if (filtroEstado === 'sin-ficha' && n.lat != null) return false;
    if (filtroEstado === 'sin-calibrar' && !n.cameras_sin_calibrar) return false;
    if (filtroEstado && ['planned', 'active', 'maintenance', 'retired'].includes(filtroEstado)
        && n.lifecycle !== filtroEstado) return false;
    if (busca && !(String(n.id) + ' ' + n.name).toLowerCase().includes(busca)) return false;
    return true;
  });

  const filas = visibles.map((n) => {
    const tr = el('tr', { clase: n.lifecycle === 'retired' ? 'fila-apagada' : '' });
    tr.appendChild(el('td', { clase: 'num' }, [
      el('a', { href: `#/nodos/${encodeURIComponent(n.network)}/${n.id}`,
                texto: '#' + n.id }),
    ]));
    tr.appendChild(el('td', { texto: n.name }));
    tr.appendChild(el('td', {}, [el('code', { texto: n.network })]));
    tr.appendChild(el('td', { texto: ROL_NODO[n.role] || n.role }));
    const c = CICLO[n.lifecycle] || { texto: n.lifecycle, clase: 'dim' };
    tr.appendChild(el('td', {}, [etiqueta(c.texto, c.clase)]));
    tr.appendChild(el('td', {}, [
      n.lat == null ? etiqueta('sin ficha', 'warn')
                    : el('span', { texto: n.lat.toFixed(4) + ', ' + n.lon.toFixed(4) }),
      n.position_source === 'panel'
        ? etiqueta('editada en el panel', 'warn') : null,
    ]));
    tr.appendChild(el('td', { clase: 'num',
      texto: n.status && n.status.battery_pct != null ? n.status.battery_pct + '%' : '—' }));
    tr.appendChild(el('td', { texto: n.status ? fmtTime(n.status.last_seen) : 'nunca' }));
    tr.appendChild(el('td', {}, [
      el('span', { texto: n.camera_count ? n.camera_count + ' cám.' : '—' }),
      n.cameras_sin_calibrar
        ? etiqueta(n.cameras_sin_calibrar + ' sin calibrar', 'warn') : null,
    ]));
    tr.appendChild(el('td', {}, [
      n.alertas_activas ? etiqueta(n.alertas_activas + ' activas', 'alarm')
                        : el('span', { clase: 'dim', texto: '—' }),
    ]));
    return tr;
  });

  const cuerpo = [];

  // Lo primero de la pantalla: quien habla y le estamos diciendo que no.
  // Un poste flasheado y vivo cuya ficha no se subió recibe 404 en su alarma
  // de incendio: la malla funciona, el router transmite, el servidor
  // responde, y la alarma se pierde. Sin esto no hay nada que lo delate.
  const desconocidos = (rechazados.resumen || []).filter((r) => r.node_addr != null);
  if (desconocidos.length) {
    const f = desconocidos.map((r) => {
      const tr = el('tr');
      tr.appendChild(el('td', { clase: 'num', texto: '#' + r.node_addr }));
      tr.appendChild(el('td', {}, [el('code', { texto: r.network || '—' })]));
      tr.appendChild(el('td', { texto: r.reject_reason || '—' }));
      tr.appendChild(el('td', { clase: 'num', texto: String(r.veces) }));
      tr.appendChild(el('td', { texto: fmtTime(r.hasta) }));
      return tr;
    });
    cuerpo.push(bloque('⚠ Nodos que hablan y estamos rechazando (24 h)', [
      nota('Un poste instalado y vivo cuya ficha no está dada de alta recibe un rechazo ' +
           'en cada mensaje, incluidas sus alarmas de incendio. La malla funciona, el ' +
           'router transmite y la alarma se pierde: no hay ningún otro sitio donde se ' +
           'vea. Da de alta el nodo con esa dirección en esa red.', 'aviso'),
      tabla(['Nodo', 'Red', 'Motivo', 'Veces', 'Último'], f),
    ], 'bloque-alarma'));
  }

  // Filtros
  const filtros = el('div', { clase: 'filtros' });
  const selRed = el('select', { id: 'f-red' });
  selRed.appendChild(el('option', { value: '', texto: 'Todas las redes' }));
  for (const r of REDES) {
    const o = el('option', { value: r.slug, texto: r.slug + ' · ' + r.name });
    if (r.slug === filtroRed) o.selected = true;
    selRed.appendChild(o);
  }
  const selEstado = el('select', { id: 'f-estado' });
  for (const [v, t] of [['', 'Todos los estados'], ['planned', 'Planificados'],
                        ['active', 'Activos'], ['maintenance', 'En mantenimiento'],
                        ['retired', 'Retirados'], ['sin-ficha', 'Sin ficha subida'],
                        ['sin-calibrar', 'Con cámaras sin calibrar']]) {
    const o = el('option', { value: v, texto: t });
    if (v === filtroEstado) o.selected = true;
    selEstado.appendChild(o);
  }
  const busq = el('input', { id: 'f-busca', type: 'search',
                             placeholder: 'buscar por número o nombre', value: busca });
  filtros.appendChild(selRed);
  filtros.appendChild(selEstado);
  filtros.appendChild(busq);
  filtros.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'recargar',
                                     texto: 'Actualizar' }));

  cuerpo.push(bloque(`Nodos (${visibles.length} de ${nodos.length})`, [
    filtros,
    visibles.length ? tabla(
      ['#', 'Nombre', 'Red', 'Papel', 'Ciclo de vida', 'Posición', 'Batería',
       'Último contacto', 'Cámaras', 'Alertas'], filas)
      : nota('Ningún nodo con esos filtros.', 'info'),
  ]));

  if (puede(SESION.role, 'nodo.crear')) {
    const activas = REDES.filter((r) => !r.archived_at);
    const redElegida = filtroRed || (activas[0] && activas[0].slug) || '';
    const ocupados = nodos.filter((n) => n.network === redElegida).map((n) => n.id);
    let libre = 1;
    while (ocupados.includes(libre)) libre++;

    const form = el('form', { clase: 'form', id: 'form-nodo' });
    form.appendChild(campo({ nombre: 'network', etiqueta: 'Red', tipo: 'select',
      valor: redElegida,
      opciones: activas.map((r) => ({ valor: r.slug, texto: r.slug + ' · ' + r.name })) }));
    form.appendChild(campo({ nombre: 'nodeAddr', etiqueta: 'Número de nodo (NODE_ID)',
      tipo: 'number', min: 1, max: 65534, valor: libre,
      ayuda: ocupados.length
        ? 'Ocupados en esa red: ' + ocupados.sort((a, b) => a - b).join(', ')
        : 'Ninguno ocupado todavía en esa red.' }));
    form.appendChild(campo({ nombre: 'devEui', etiqueta: 'DevEUI (solo redes LoRaWAN)',
      pista: '70b3d57ed0012345',
      ayuda: 'En una red LoRaWAN el sensor se identifica por su DevEUI (16 hex, viene en la ' +
             'etiqueta del dispositivo y en el servidor de red); el número de nodo, el papel ' +
             'y las cámaras no aplican. En una red de la malla, déjalo vacío.' }));
    form.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre', pista: 'Poste Font Groga' }));
    form.appendChild(campo({ nombre: 'role', etiqueta: 'Papel en la malla', tipo: 'select',
      valor: 'sensor',
      opciones: [{ valor: 'sensor', texto: 'Sensor (cámaras)' },
                 { valor: 'repeater', texto: 'Repetidor' },
                 { valor: 'router', texto: 'Router (salida a la plataforma)' }],
      ayuda: 'El papel y el número de cámaras SE FIJAN AL FLASHEAR: aquí solo se declara ' +
             'lo que se va a flashear, para que la ficha y el hierro coincidan.' }));
    form.appendChild(campo({ nombre: 'cameras', etiqueta: 'Cámaras', tipo: 'number',
      min: 0, max: 4, valor: 0,
      ayuda: 'Crea los huecos SIN CALIBRAR. Hasta que se apunten, la posición estimada ' +
             'del foco de este nodo no es de fiar.' }));
    form.appendChild(campo({ nombre: 'notes', etiqueta: 'Notas', tipo: 'textarea', filas: 2 }));
    form.appendChild(el('button', { type: 'submit', clase: 'btn',
                                    texto: 'Dar de alta (planificado)' }));

    cuerpo.push(bloque('Nuevo nodo', [
      nota('El nodo nace PLANIFICADO y pasa a activo solo con su primer mensaje, que es ' +
           'el único hecho que demuestra que está instalado y que la malla lo oye. ' +
           'Aquí no se pide posición a propósito: una coordenada puesta a ojo es ' +
           'indistinguible de una levantada con GPS, y es el vértice desde el que se ' +
           'proyectan los incendios. La sube la app de campo desde el poste.', 'aviso'),
      form,
    ]));
  }

  pinta(cuerpo);

  // --- listeners de esta vista ---
  const aplica = () => {
    const p = new URLSearchParams();
    if (document.getElementById('f-red').value) p.set('red', document.getElementById('f-red').value);
    if (document.getElementById('f-estado').value) p.set('estado', document.getElementById('f-estado').value);
    if (document.getElementById('f-busca').value) p.set('q', document.getElementById('f-busca').value);
    // El emplazamiento activo se conserva en la URL: aplicar un filtro no
    // puede sacarte del monte que estabas mirando.
    if (CTX && CTX.sitio) p.set('site', CTX.sitio.slug);
    window.location.hash = '#/nodos' + (p.toString() ? '?' + p : '');
  };
  document.getElementById('f-red').addEventListener('change', aplica);
  document.getElementById('f-estado').addEventListener('change', aplica);
  document.getElementById('f-busca').addEventListener('change', aplica);

  const form = document.getElementById('form-nodo');
  if (form) {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(form);
      try {
        const r = await pide('/api/nodes', { cuerpo: {
          network: v.network, nodeAddr: numero(v.nodeAddr), name: v.name,
          role: v.role, cameras: numero(v.cameras) || 0, notes: v.notes || null,
          devEui: v.devEui || undefined,
        } });
        aviso(r.aviso || 'Nodo dado de alta.');
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    });
  }
}

// =====================================================================
// Vista: FICHA DE UN NODO
// =====================================================================
// De donde sale el dato de firmware. Importa para saber cuanto fiarse: un
// manifiesto trae el sha256 del binario que se grabo de verdad; una anotacion
// manual es lo que alguien recuerda.
// Ciclo de servicio del EMPLAZAMIENTO (migracion 010). No confundir con el
// ciclo de vida del NODO (CICLO): aquel dice si un poste esta instalado, este
// dice si la INSTALACION esta entregada. Un emplazamiento "planificado" no es
// una averia: es trabajo por hacer.
const SERVICIO = {
  planned: { texto: 'planificado', clase: 'plan' },
  commissioning: { texto: 'en puesta en marcha', clase: 'warn' },
  operational: { texto: 'operativo', clase: 'ok' },
  maintenance: { texto: 'en mantenimiento', clase: 'warn' },
  retired: { texto: 'retirado', clase: 'dim' },
};

const FUENTE_FW = {
  flasher_manifest: 'manifiesto del flasher (con huella del binario)',
  config_link: 'declarado por el nodo en el enlace de configuración',
  manual: 'anotado a mano',
};

// Valor de un canal para leerlo. Los tipos compuestos del contrato v3
// (docs/datos-genericos.md §1) son objetos: posicion y foco termico.
function valorCanal(c) {
  const v = c.valor;
  if (v && typeof v === 'object') {
    if (c.tipo === 'POSITION' && Number.isFinite(v.lat)) {
      return `${v.lat.toFixed(6)}, ${v.lon.toFixed(6)}`;
    }
    if (c.tipo === 'THERMAL_SPOT' && Number.isFinite(v.t)) {
      return `${v.t} °C en el píxel (${v.x}, ${v.y})`;
    }
    return JSON.stringify(v);
  }
  return `${v} ${c.unidad === 'C' ? '°C' : (c.unidad || '')}`.trim();
}

// Canales del nucleo de datos (MSG_DATA) y tramas del tunel serie
// (MSG_SERIAL). Solo aparece si el nodo ha mandado alguno de los dos: en un
// poste de camara sin canales seria un bloque vacio que no explica nada.
function vistaDatosNodo(datos) {
  const canales = (datos && datos.canales) || [];
  const tramas = (datos && datos.tramas) || [];
  const incompletas = (datos && datos.incompletas) || [];
  if (!canales.length && !tramas.length && !incompletas.length) return null;

  const partes = [];
  if (canales.length) {
    const tabla = el('table', { clase: 'tabla' }, [
      el('thead', {}, [el('tr', {}, ['Canal', 'Tipo', 'Valor', 'Leído'].map(
        (h) => el('th', { texto: h })))]),
      el('tbody', {}, canales.map((c) => el('tr', {}, [
        el('td', { texto: String(c.canal) }),
        el('td', { clase: 'dim', texto: c.tipo || '—' }),
        // Un error NO es un valor: se dice en rojo y se deja el ultimo bueno
        // al lado, con su hora, para que no se lea como lectura actual.
        el('td', {}, c.error != null
          ? [el('span', { clase: 'texto-alarma', texto: `sin lectura (${c.texto || c.error})` }),
             c.valor != null
               ? el('span', { clase: 'dim', texto: ` · último bueno ${valorCanal(c)}` })
               : null]
          : [el('strong', { texto: valorCanal(c) })]),
        el('td', { clase: 'dim', texto: c.at ? fmtTime(c.at) : '—' }),
      ]))),
    ]);
    partes.push(tabla);
  }

  if (tramas.length || incompletas.length) {
    partes.push(el('h3', { texto: 'Túnel serie (RS-485)' }));
    if (incompletas.length) {
      partes.push(nota(`${incompletas.length} trama(s) se quedaron a medias en las últimas 24 h. ` +
        'Faltan fragmentos que no llegaron por ningún router: mira la cobertura del nodo.',
        'aviso'));
    }
    const filas = [
      ...incompletas.map((x) => ({ ts: x.started_at, incompleta: x })),
      ...tramas.map((x) => ({ ts: x.ts, trama: x })),
    ].sort((a, b) => new Date(b.ts) - new Date(a.ts)).slice(0, 20);
    partes.push(el('table', { clase: 'tabla' }, [
      el('thead', {}, [el('tr', {}, ['Hora', 'Puerto', 'Tamaño', 'Contenido'].map(
        (h) => el('th', { texto: h })))]),
      el('tbody', {}, filas.map((f) => {
        if (f.incompleta) {
          const x = f.incompleta;
          return el('tr', {}, [
            el('td', { texto: fmtTime(x.started_at) }),
            el('td', { texto: String(x.port) }),
            el('td', { texto: `${x.recibidos}/${x.total} fragm.` }),
            el('td', { clase: 'texto-aviso', texto: 'incompleta: no se entrega' }),
          ]);
        }
        const x = f.trama;
        return el('tr', {}, [
          el('td', { texto: fmtTime(x.ts) }),
          el('td', { texto: String(x.port) }),
          el('td', { texto: `${x.bytes} B` + (x.frags > 1 ? ` · ${x.frags} fragm.` : '') }),
          // El hex completo va en el title: el texto es para leer, el hex para comparar
          el('td', { clase: 'trama-serie' }, [el('code', { title: x.hex, texto: x.texto })]),
        ]);
      })),
    ]));
  }
  return bloque('Datos del nodo (canales y túnel serie)', partes);
}

async function vistaNodo(redSlug, addr) {
  const q = '?network=' + encodeURIComponent(redSlug);
  const [d, perfiles, telemetria, datos] = await Promise.all([
    pide(`/api/nodes/${addr}${q}`),
    pide('/api/profiles').catch(() => ({ profiles: [] })),
    pide(`/api/nodes/${addr}/telemetry${q}&hours=168`).catch(() => ({ samples: [] })),
    pide(`/api/nodes/${addr}/datos${q}&hours=24`)
      .catch(() => ({ canales: [], tramas: [], incompletas: [] })),
  ]);
  const n = d.node;
  const ciclo = CICLO[n.lifecycle] || { texto: n.lifecycle, clase: 'dim' };

  const cabecera = el('div', { clase: 'ficha-cabecera' }, [
    el('h1', { texto: `#${n.id} · ${n.name}` }),
    etiqueta(ciclo.texto, ciclo.clase),
    el('code', { texto: n.network }),
    n.dev_eui
      ? el('span', { clase: 'dim', texto: 'LoRaWAN · DevEUI ' }, [el('code', { texto: n.dev_eui })])
      : el('span', { clase: 'dim', texto: ROL_NODO[n.role] || n.role }),
    n.profile ? el('span', { clase: 'dim', texto: n.profile }) : null,
  ]);

  // --- estado actual ---
  const st = n.status || {};
  const estado = el('dl', { clase: 'datos' });
  const dato = (k, v) => {
    estado.appendChild(el('dt', { texto: k }));
    estado.appendChild(typeof v === 'string' ? el('dd', { texto: v }) : el('dd', {}, [v]));
  };
  dato('Último contacto', n.status ? fmtTime(st.last_seen) : 'nunca ha emitido');
  dato('Última telemetría', n.status ? fmtTime(st.last_telemetry) : '—');
  dato('Batería', st.battery_pct != null ? st.battery_pct + '%' : '—');
  dato('RSSI del enlace', st.last_rssi_dbm != null ? st.last_rssi_dbm + ' dBm' : '—');
  dato('Entró por el router', st.gateway_id != null ? '#' + st.gateway_id : '—');
  // Solo en routers con firmware que lo declara (envoltura.linkType). "4g" es
  // un router 4G externo: lo que importa es que gasta datos moviles.
  if (st.link_type) {
    dato('Salida a Internet', st.link_type === '4g'
      ? el('span', { clase: 'texto-aviso', texto: '4G por router externo (datos móviles)' })
      : 'WiFi');
  }
  if (st.duty_remaining_s != null) {
    dato('Presupuesto de emisión',
         st.duty_remaining_s <= 0
           ? el('span', { clase: 'texto-alarma',
                          texto: '0 s — solo emitirá emergencias' })
           : st.duty_remaining_s + ' s');
  }
  if (st.access_iface) {
    dato('Interfaz de configuración',
         el('span', { clase: 'texto-aviso',
                      texto: 'ABIERTA' + (st.access_left_min != null
                        ? ` (${st.access_left_min} min)` : '') }));
  }
  dato('Dado de alta', fmtFecha(n.created_at));
  dato('Primer mensaje', n.activated_at ? fmtFecha(n.activated_at) : 'todavía ninguno');

  // --- ficha editable ---
  const bloques = [
    bloque('Estado (lo que el nodo ha contado)', [estado]),
  ];
  const bloqueDatos = vistaDatosNodo(datos);
  if (bloqueDatos) bloques.push(bloqueDatos);

  const puedeEditar = puede(SESION.role, 'nodo.editar');
  const formFicha = el('form', { clase: 'form form-ancho', id: 'form-ficha' });
  formFicha.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre', valor: n.name }));
  formFicha.appendChild(campo({ nombre: 'altM', etiqueta: 'Altitud del terreno (m)',
    tipo: 'number', paso: '0.1', valor: n.alt_m }));
  formFicha.appendChild(campo({ nombre: 'towerM', etiqueta: 'Altura sobre el suelo (m)',
    tipo: 'number', paso: '0.1', valor: n.tower_m,
    ayuda: 'La altura de la cámara sobre el terreno. Entra directamente en el cálculo ' +
           'de la distancia al foco.' }));
  formFicha.appendChild(campo({ nombre: 'profile', etiqueta: 'Perfil de dispositivo',
    tipo: 'select', valor: n.profile || '',
    opciones: (perfiles.profiles || []).map((x) => ({
      valor: x.slug, texto: x.name + (x.del_catalogo ? '' : ' (propio)') })),
    ayuda: 'Qué SABE HACER este nodo: decide qué decodificador aplica a su payload y ' +
           'con qué umbrales se juzga su salud. No cambia el hierro: si aquí pone una ' +
           'cosa y el nodo es otra, la plataforma interpretará mal lo que le llegue.' }));
  formFicha.appendChild(campo({ nombre: 'notes', etiqueta: 'Notas', tipo: 'textarea',
    valor: n.notes || '', filas: 2 }));
  formFicha.appendChild(el('button', { type: 'submit', clase: 'btn', texto: 'Guardar ficha' }));

  bloques.push(bloque('Ficha en la plataforma (editable)', [
    nota('Esto es lo que la plataforma CREE de este nodo. Cambiarlo tiene efecto ' +
         'inmediato aquí y no toca el hierro.', 'info'),
    puedeEditar ? formFicha : nota('Tu rol no permite editar la ficha.', 'info'),
  ]));

  // --- firmware: que binario lleva y desde cuando ---
  //
  // La plataforma NO puede deducirlo: la telemetría no trae la versión y no
  // hay canal OTA. Lo único que existe es el manifiesto que el flasher escribe
  // al grabar, y ese manifiesto identifica el PUERTO del taller, no el poste;
  // por eso la atribución la hace una persona aquí.
  const fw = d.firmware;
  const bloqueFw = [];
  if (fw) {
    const dlFw = el('dl', { clase: 'datos' });
    const datoFw = (k, v) => { dlFw.appendChild(el('dt', { texto: k }));
      dlFw.appendChild(typeof v === 'string' ? el('dd', { texto: v }) : el('dd', {}, [v])); };
    datoFw('Versión', fw.version);
    datoFw('Grabado', `${fmtFecha(fw.flashed_at)} · ${fmtTime(fw.flashed_at)}`);
    // La huella completa no cabe en pantalla y lo que se compara de un vistazo
    // son los primeros dígitos; el valor entero va en el title para copiarlo.
    datoFw('Huella del binario', el('code', { title: fw.sha256,
      texto: fw.sha256.slice(0, 16) + '…' }));
    if (fw.commit_sha) datoFw('Commit', el('code', { texto: fw.commit_sha.slice(0, 12) }));
    if (fw.port) datoFw('Puerto del taller', fw.port);
    datoFw('Procedencia', FUENTE_FW[fw.source] || fw.source);
    bloqueFw.push(dlFw);
  } else {
    bloqueFw.push(nota('No hay ninguna grabación registrada en este poste, así que la ' +
      'plataforma no sabe qué firmware lleva. Cuando salga una vulnerabilidad del ESP32, ' +
      'este nodo no aparecerá en ninguna lista y habrá que ir a verlo.', 'aviso'));
  }
  if (puede(SESION.role, 'nodo.editar')) {
    const formFw = el('form', { clase: 'form form-ancho', id: 'form-firmware' });
    formFw.appendChild(campo({ nombre: 'manifest', etiqueta: 'Manifiesto del flasher',
      tipo: 'textarea', filas: 4,
      ayuda: 'Pega el JSON que el flasher (`flasher/`) deja en generated/manifests/ después de ' +
             'grabar este poste. Se acepta tal cual, sin editarlo.' }));
    formFw.appendChild(campo({ nombre: 'notes', etiqueta: 'Nota (opcional)',
      pista: 'sustitución de la placa, vuelta de taller…' }));
    formFw.appendChild(el('button', { type: 'submit', clase: 'btn',
      texto: 'Registrar la grabación' }));
    formFw.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const crudo = formFw.elements.manifest.value.trim();
      if (!crudo) return aviso('Pega el manifiesto del flasher.', 'error');
      let manifest;
      try {
        manifest = JSON.parse(crudo);
      } catch (e) {
        // Se distingue el JSON mal pegado del manifiesto incompleto: son dos
        // errores con dos arreglos distintos.
        return aviso('Eso no es JSON válido: pega el fichero completo, con sus llaves.',
                     'error');
      }
      try {
        const r = await pide(`/api/nodes/${addr}/firmware${q}`,
          { cuerpo: { manifest, notes: formFw.elements.notes.value || null } });
        aviso(r.yaEstaba ? r.aviso : `Registrada la versión ${r.firmware.version}.`,
              r.yaEstaba ? 'aviso' : 'ok');
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    });
    bloqueFw.push(formFw);
  }
  bloques.push(bloque('Firmware del poste', bloqueFw));

  // --- posición: acción aparte, con motivo ---
  const posicion = el('div', {}, [
    el('p', {}, [
      el('b', { texto: 'Posición actual: ' }),
      el('span', { texto: n.lat == null ? 'sin ficha subida'
                        : `${n.lat.toFixed(6)}, ${n.lon.toFixed(6)}` }),
    ]),
    el('p', { clase: 'dim', texto:
      'Origen: ' + (n.position_source === 'nodo' ? 'la subió la app tras releer el nodo'
                 : n.position_source === 'panel' ? 'editada en el panel'
                 : n.position_source === 'import' ? 'importada de la instalación anterior'
                 : 'sin registrar') +
      (n.position_set_at ? ' · ' + fmtFecha(n.position_set_at) : '') }),
    n.position_note ? el('p', { clase: 'dim', texto: 'Motivo: ' + n.position_note }) : null,
  ]);

  if (n.position_source === 'panel') {
    posicion.appendChild(nota(
      'Esta posición se editó en el panel y el nodo NO lo sabe. La app de campo sube ' +
      'lo que el nodo dice tener: la próxima vez que un técnico toque este poste con ' +
      'la app, esta corrección desaparecerá. Llévala al nodo.', 'aviso'));
  }

  if (puede(SESION.role, 'nodo.reposicionar')) {
    const formPos = el('form', { clase: 'form', id: 'form-pos' });
    formPos.appendChild(campo({ nombre: 'lat', etiqueta: 'Latitud', tipo: 'number',
      paso: 'any', valor: n.lat == null ? '' : n.lat, ancho: 'medio' }));
    formPos.appendChild(campo({ nombre: 'lon', etiqueta: 'Longitud', tipo: 'number',
      paso: 'any', valor: n.lon == null ? '' : n.lon, ancho: 'medio' }));
    formPos.appendChild(campo({ nombre: 'motivo', etiqueta: 'Motivo del cambio',
      pista: 'se replanteó el poste 30 m al sur',
      ayuda: 'Obligatorio: mover el poste recalibra TODAS sus cámaras y marca su ' +
             'histórico de estimaciones como no comparable.' }));
    formPos.appendChild(el('button', { type: 'submit', clase: 'btn btn-cuidado',
                                       texto: 'Reposicionar' }));
    posicion.appendChild(formPos);
  }

  bloques.push(bloque('Emplazamiento', [
    nota('La posición es el vértice desde el que la plataforma proyecta los incendios ' +
         'que ve este nodo. Un error aquí desplaza el foco estimado exactamente lo ' +
         'mismo, y no hay ningún síntoma que lo delate.', 'aviso'),
    posicion,
  ]));

  // --- cámaras, con brújula ---
  if (d.cameras.length || n.role === 'sensor') {
    const filasCam = d.cameras.map((c) => {
      const tr = el('tr');
      tr.appendChild(el('td', { clase: 'num', texto: String(c.camera_id) }));
      tr.appendChild(el('td', { texto: c.label || '—' }));
      tr.appendChild(el('td', { clase: 'num', texto: c.azimuth_deg + '°' }));
      tr.appendChild(el('td', { clase: 'num', texto: c.tilt_deg + '°' }));
      tr.appendChild(el('td', { clase: 'num', texto: `${c.fov_h_deg}×${c.fov_v_deg}°` }));
      tr.appendChild(el('td', { clase: 'num', texto: `${c.res_x}×${c.res_y}` }));
      tr.appendChild(el('td', {}, [
        c.calibrated_at ? el('span', { texto: 'v' + c.calib_version })
                        : etiqueta('sin calibrar', 'warn'),
      ]));
      const acc = el('td', { clase: 'acciones' });
      if (puede(SESION.role, 'nodo.camaras')) {
        acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'borrar-camara',
          dataCam: c.camera_id, texto: 'Quitar' }));
      }
      tr.appendChild(acc);
      return tr;
    });

    const hijos = [
      nota('El azimut es el rumbo del centro de la imagen. Un azimut girado 180° es ' +
           'invisible como número y evidente en el dibujo: compruébalo aquí antes de ' +
           'fiarte de una estimación de foco.', 'info'),
      brujula(d.cameras),
      d.cameras.length
        ? tabla(['#', 'Etiqueta', 'Azimut', 'Tilt', 'FOV', 'Resolución', 'Calibración', ''],
                filasCam)
        : nota('Este nodo no tiene ninguna cámara dada de alta.', 'info'),
    ];
    if (puede(SESION.role, 'nodo.camaras') && d.cameras.length < 4) {
      hijos.push(el('button', { clase: 'btn-mini', dataAccion: 'anadir-camara',
                                texto: '+ Añadir cámara' }));
    }
    bloques.push(bloque('Cámaras térmicas', hijos));
  }

  // --- lo que NO se toca desde aquí ---
  bloques.push(bloque('Configuración del nodo físico (sólo lectura)', [
    nota('La plataforma no configura nodos: no guarda la clave de configuración del ' +
         'nodo ni tiene canal para usarla. Lo de abajo se fija al flashear o se ' +
         'escribe en el monte con la app de campo, junto al poste.', 'info'),
    (() => {
      const dl = el('dl', { clase: 'datos' });
      const f = (k, v, donde) => {
        dl.appendChild(el('dt', { texto: k }));
        dl.appendChild(el('dd', {}, [
          el('span', { texto: v }),
          el('small', { clase: 'ayuda', texto: ' — ' + donde }),
        ]));
      };
      f('Número de nodo (NODE_ID)', String(n.id), 'se asigna al nodo desde la app de campo');
      f('Papel en la malla', ROL_NODO[n.role] || n.role, 'se asigna desde la app de campo');
      f('Número de cámaras', String(n.camera_count), 'se asigna desde la app de campo');
      f('Clave de malla', 'no la guarda la plataforma',
        'la asigna la app de campo; de ella se deriva el código que abre los postes');
      f('URL de ingesta y token', 'se provisionan en el nodo',
        'con set:prov desde la app de campo');
      f('WiFi y credenciales de cámara', 'se provisionan en el nodo',
        'son del sitio y no pasan por la plataforma');
      return dl;
    })(),
  ], 'bloque-hierro'));

  // --- telemetría: la serie que el esquema anterior no guardaba ---
  const muestras = telemetria.samples || [];
  if (muestras.length) {
    bloques.push(bloque('Telemetría (7 días)', [
      nota(`${muestras.length} latido(s). El esquema anterior sólo guardaba el último ` +
           'valor de cada magnitud: esta serie no existía.', 'info'),
      grafica(muestras, 'battery_pct', 'Batería (%)', 0, 100),
      grafica(muestras, 'duty_remaining_s', 'Presupuesto de emisión (s)', 0, 3600),
    ]));
  }

  // --- histórico ---
  if (d.events.length) {
    const filasEv = d.events.map((e) => {
      const tr = el('tr');
      tr.appendChild(el('td', { clase: 'num', texto: String(e.source_event_id) }));
      tr.appendChild(el('td', { texto: TIPO_EVENTO[e.kind] || e.kind }));
      tr.appendChild(el('td', {}, [
        etiqueta(ESTADO_EVENTO[e.status] || e.status,
                 e.status === 'active' ? 'alarm'
                 : e.status === 'acknowledged' ? 'warn' : 'dim'),
        e.simulated ? etiqueta('simulada', 'dim') : null,
      ]));
      tr.appendChild(el('td', { clase: 'num',
        texto: e.max_temp_c != null ? e.max_temp_c.toFixed(1) + ' °C' : '—' }));
      tr.appendChild(el('td', {}, [
        e.fire_lat != null
          ? el('span', { texto: `${e.fire_lat.toFixed(5)}, ${e.fire_lon.toFixed(5)}` })
          : el('span', { clase: 'dim', texto: 'no estimable' }),
        e.optical_axis_only ? etiqueta('eje óptico', 'warn') : null,
      ]));
      tr.appendChild(el('td', { texto: fmtTime(e.last_seen) }));
      return tr;
    });
    bloques.push(bloque('Últimos eventos', [
      tabla(['Evento', 'Tipo', 'Estado', 'Temp. máx', 'Foco estimado', 'Visto'], filasEv),
    ]));
  }

  if (d.uplinks.length) {
    const filasUp = d.uplinks.map((u) => {
      const tr = el('tr', { clase: u.accepted ? '' : 'fila-rechazada' });
      tr.appendChild(el('td', { texto: fmtTime(u.received_at) }));
      tr.appendChild(el('td', { clase: 'num', texto: String(u.msg_type) }));
      tr.appendChild(el('td', { clase: 'num',
        texto: u.gateway_addr != null ? '#' + u.gateway_addr : '—' }));
      tr.appendChild(el('td', { texto: u.transport }));
      tr.appendChild(el('td', {}, [
        u.accepted ? el('span', { texto: 'aceptado' })
                   : el('span', { clase: 'texto-alarma',
                                  texto: u.reject_reason || 'rechazado' }),
      ]));
      return tr;
    });
    bloques.push(bloque('Últimos mensajes recibidos', [
      tabla(['Cuándo', 'Tipo', 'Router', 'Vía', 'Resultado'], filasUp),
    ]));
  }

  // --- acciones de ciclo de vida ---
  const acciones = el('div', { clase: 'acciones-ficha' });
  if (puede(SESION.role, 'nodo.estado') && n.lifecycle !== 'retired') {
    acciones.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'estado-nodo',
      dataEstado: n.lifecycle === 'maintenance' ? 'active' : 'maintenance',
      texto: n.lifecycle === 'maintenance' ? 'Sacar de mantenimiento' : 'Poner en mantenimiento' }));
  }
  if (puede(SESION.role, 'nodo.retirar')) {
    acciones.appendChild(el('button', {
      clase: 'btn-mini btn-cuidado', dataAccion: n.lifecycle === 'retired' ? 'restaurar-nodo' : 'retirar-nodo',
      texto: n.lifecycle === 'retired' ? 'Restaurar' : 'Retirar' }));
  }
  if (puede(SESION.role, 'nodo.borrar') && !n.activated_at && n.lifecycle === 'planned') {
    acciones.appendChild(el('button', { clase: 'btn-mini btn-cuidado',
      dataAccion: 'borrar-nodo', texto: 'Borrar (nunca ha emitido)' }));
  }
  if (acciones.childNodes.length) bloques.push(bloque('Ciclo de vida', [acciones]));

  pinta([el('div', {}, [
    el('a', { href: '#/nodos', clase: 'volver', texto: '‹ Nodos' }),
    cabecera,
  ])].concat(bloques));

  // --- listeners ---
  const fFicha = document.getElementById('form-ficha');
  if (fFicha) {
    fFicha.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(fFicha);
      try {
        await pide(`/api/nodes/${addr}${q}`, { method: 'PATCH', cuerpo: {
          name: v.name, notes: v.notes, altM: numero(v.altM), towerM: numero(v.towerM),
          profile: v.profile || undefined,
        } });
        aviso('Ficha guardada.');
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    });
  }

  const fPos = document.getElementById('form-pos');
  if (fPos) {
    fPos.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(fPos);
      const cams = d.cameras.length;
      const seguir = window.confirm(
        `Vas a mover el poste #${n.id} en la plataforma.\n\n` +
        (cams ? `Esto recalibra sus ${cams} cámara(s) y marca su histórico de ` +
                'estimaciones de foco como no comparable.\n\n' : '') +
        'El nodo NO se entera: la app de campo sube lo que el nodo dice tener, así que ' +
        'la próxima sincronización puede revertirlo.\n\n¿Continuar?');
      if (!seguir) return;
      try {
        const r = await pide(`/api/nodes/${addr}/reposition${q}`, { cuerpo: {
          lat: numero(v.lat), lon: numero(v.lon), motivo: v.motivo,
        } });
        aviso((r.metros != null ? `Movido ${r.metros} m. ` : '') + r.aviso, 'aviso');
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    });
  }
}

// Gráfica de una magnitud de la telemetría. SVG a mano por createElementNS:
// meter una librería de gráficas obligaría a ensanchar script-src en la CSP, y
// esa es justo la barrera que protege del XSS almacenado que llega por el
// nombre de un nodo, que lo escribe la app y se repinta solo.
function grafica(muestras, clave, titulo, min, max) {
  const NS = 'http://www.w3.org/2000/svg';
  const puntos = muestras
    .map((m) => ({ t: new Date(m.ts).getTime(), v: m.payload && m.payload[clave] }))
    .filter((p) => typeof p.v === 'number' && !isNaN(p.t));

  const caja = el('div', { clase: 'grafica' });
  caja.appendChild(el('h3', { texto: titulo }));
  if (puntos.length < 2) {
    caja.appendChild(nota('Menos de dos lecturas: no hay serie que dibujar.', 'info'));
    return caja;
  }

  const W = 620, H = 110, P = 26;
  const t0 = puntos[0].t, t1 = puntos[puntos.length - 1].t || t0 + 1;
  const x = (t) => P + ((t - t0) / (t1 - t0 || 1)) * (W - P - 8);
  const y = (v) => H - P + 6 - ((v - min) / (max - min || 1)) * (H - P - 6);

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'serie');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', titulo);

  for (const v of [min, (min + max) / 2, max]) {
    const l = document.createElementNS(NS, 'line');
    l.setAttribute('x1', P); l.setAttribute('x2', W - 8);
    l.setAttribute('y1', y(v)); l.setAttribute('y2', y(v));
    l.setAttribute('class', 'serie-guia');
    svg.appendChild(l);
    const tx = document.createElementNS(NS, 'text');
    tx.setAttribute('x', P - 5); tx.setAttribute('y', y(v) + 3);
    tx.setAttribute('class', 'serie-eje');
    tx.textContent = String(Math.round(v));
    svg.appendChild(tx);
  }

  const linea = document.createElementNS(NS, 'polyline');
  linea.setAttribute('points', puntos.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' '));
  linea.setAttribute('class', 'serie-linea');
  svg.appendChild(linea);

  const ultimo = puntos[puntos.length - 1];
  const punto = document.createElementNS(NS, 'circle');
  punto.setAttribute('cx', x(ultimo.t)); punto.setAttribute('cy', y(ultimo.v));
  punto.setAttribute('r', 3);
  punto.setAttribute('class', 'serie-ultimo');
  svg.appendChild(punto);

  caja.appendChild(svg);
  caja.appendChild(el('small', { clase: 'ayuda',
    texto: `${fmtFecha(puntos[0].t)} → ${fmtFecha(ultimo.t)} · último ${ultimo.v}` }));
  return caja;
}

// Brújula con los sectores de cada cámara. SVG por createElementNS: meter
// una librería de gráficas obligaría a ensanchar script-src, que es justo la
// barrera que protege del XSS almacenado que llega por el nombre de un nodo.
function brujula(camaras) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '-110 -110 220 220');
  svg.setAttribute('class', 'brujula');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Orientación de las cámaras');

  const circ = document.createElementNS(NS, 'circle');
  circ.setAttribute('r', '92');
  circ.setAttribute('class', 'brujula-borde');
  svg.appendChild(circ);

  for (const [t, x, y] of [['N', 0, -98], ['E', 98, 4], ['S', 0, 104], ['O', -98, 4]]) {
    const tx = document.createElementNS(NS, 'text');
    tx.setAttribute('x', x); tx.setAttribute('y', y);
    tx.setAttribute('class', 'brujula-cardinal');
    tx.textContent = t;
    svg.appendChild(tx);
  }

  const rad = (g) => (g - 90) * Math.PI / 180;
  for (const c of camaras) {
    const a0 = rad(c.azimuth_deg - c.fov_h_deg / 2);
    const a1 = rad(c.azimuth_deg + c.fov_h_deg / 2);
    const R = 88;
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', `M 0 0 L ${(R * Math.cos(a0)).toFixed(1)} ${(R * Math.sin(a0)).toFixed(1)} ` +
      `A ${R} ${R} 0 0 1 ${(R * Math.cos(a1)).toFixed(1)} ${(R * Math.sin(a1)).toFixed(1)} Z`);
    p.setAttribute('class', 'brujula-sector' + (c.calibrated_at ? '' : ' sin-calibrar'));
    const titulo = document.createElementNS(NS, 'title');
    titulo.textContent = `Cámara ${c.camera_id}: ${c.azimuth_deg}° ±${c.fov_h_deg / 2}°` +
                         (c.calibrated_at ? '' : ' — SIN CALIBRAR');
    p.appendChild(titulo);
    svg.appendChild(p);

    const et = document.createElementNS(NS, 'text');
    const am = rad(c.azimuth_deg);
    et.setAttribute('x', (60 * Math.cos(am)).toFixed(1));
    et.setAttribute('y', (60 * Math.sin(am) + 4).toFixed(1));
    et.setAttribute('class', 'brujula-num');
    et.textContent = String(c.camera_id);
    svg.appendChild(et);
  }
  return svg;
}

// =====================================================================
// Vista: CREDENCIALES
// =====================================================================
async function vistaCredenciales(params) {
  const [{ credentials }, redes] = await Promise.all([
    // Las credenciales se listan TODAS (revocar la equivocada deja un
    // despliegue mudo: mejor verlas juntas); el selector de red del
    // formulario si respeta el emplazamiento activo.
    pide('/api/ingest-credentials'), pide('/api/networks' + A.qSitio()),
  ]);
  REDES = redes.networks;

  // Filtro por URL (submenu del rail): ?estado=activas|sin-uso|revocadas
  const filtro = params ? params.get('estado') || '' : '';
  const FILTROS = { activas: 'activas', 'sin-uso': 'nunca usadas', revocadas: 'revocadas' };
  const lista = credentials.filter((c) => {
    if (filtro === 'activas') return !c.revoked_at;
    if (filtro === 'revocadas') return !!c.revoked_at;
    if (filtro === 'sin-uso') return !c.revoked_at && !c.last_used_at;
    return true;
  });

  const filas = lista.map((c) => {
    const tr = el('tr', { clase: c.revoked_at ? 'fila-apagada' : '' });
    tr.appendChild(el('td', { texto: c.label }));
    tr.appendChild(el('td', {}, [el('code', { texto: c.network || '—' })]));
    tr.appendChild(el('td', { clase: 'num',
      texto: c.node_addr != null ? '#' + c.node_addr : 'toda la red' }));
    tr.appendChild(el('td', {}, [el('code', { texto: c.token_prefix + '…' })]));
    tr.appendChild(el('td', { texto: fmtFecha(c.created_at) }));
    tr.appendChild(el('td', {}, [
      c.last_used_at
        ? el('span', { texto: fmtTime(c.last_used_at) })
        : etiqueta('nunca usada', 'warn'),
    ]));
    const acc = el('td', { clase: 'acciones' });
    if (!c.revoked_at && puede(SESION.role, 'credencial.revocar')) {
      acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'revocar',
        dataId: c.id, dataRed: c.network || '', dataNodo: c.node_addr == null ? '' : c.node_addr,
        texto: 'Revocar' }));
    } else if (c.revoked_at) {
      acc.appendChild(el('span', { clase: 'dim', texto: 'revocada ' + fmtTime(c.revoked_at) }));
    }
    tr.appendChild(acc);
    return tr;
  });

  const cuerpo = [bloque('Credenciales de ingesta', [
    nota('Una credencial nunca usada es un router que no ha hablado nunca: o no está ' +
         'flasheado, o no llega a la plataforma. El token no se puede recuperar: sólo ' +
         'se ve al emitirlo.', 'info'),
    FILTROS[filtro]
      ? el('p', { clase: 'dim' }, [
          el('span', { texto: `Filtro: ${FILTROS[filtro]} (${lista.length}) · ` }),
          el('a', { href: '#/credenciales', texto: 'quitar' }),
        ])
      : null,
    lista.length
      ? tabla(['Etiqueta', 'Red', 'Router', 'Prefijo', 'Emitida', 'Último uso', ''], filas)
      : nota(filtro
          ? 'Ninguna credencial con ese filtro.'
          : 'Ninguna credencial. Sin credencial, ningún router puede subir nada.', 'aviso'),
  ])];

  if (puede(SESION.role, 'credencial.emitir')) {
    const form = el('form', { clase: 'form', id: 'form-cred' });
    form.appendChild(campo({ nombre: 'network', etiqueta: 'Red', tipo: 'select',
      opciones: REDES.filter((r) => !r.archived_at)
        .map((r) => ({ valor: r.slug, texto: r.slug + ' · ' + r.name })) }));
    form.appendChild(campo({ nombre: 'nodeAddr', etiqueta: 'Router (NODE_ID)',
      tipo: 'number', min: 1, max: 65534,
      ayuda: 'UNA CREDENCIAL POR ROUTER. Así la credencial identifica al emisor y la ' +
             'plataforma puede exigir que el mensaje venga de ese nodo. Una credencial ' +
             'sin router vale para hablar en nombre de cualquiera, incluido apagar una ' +
             'alarma.' }));
    form.appendChild(campo({ nombre: 'label', etiqueta: 'Etiqueta', pista: 'Router 1 (4G)' }));
    form.appendChild(el('button', { type: 'submit', clase: 'btn', texto: 'Emitir credencial' }));
    cuerpo.push(bloque('Emitir credencial', [form]));
  }

  pinta(cuerpo);

  const form = document.getElementById('form-cred');
  if (form) {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(form);
      try {
        const r = await pide('/api/ingest-credentials', { cuerpo: {
          network: v.network, nodeAddr: numero(v.nodeAddr), label: v.label || undefined,
        } });
        muestraToken(r);
      } catch (e) { aviso(e.message, 'error'); }
    });
  }
}

// Diálogo bloqueante del token. Se enseña una vez y no se puede recuperar:
// si se cerrara solo, habría que revocar y emitir otra.
function muestraToken(r) {
  const url = window.location.origin + '/api/t/' + SESION.tenant.slug + '/ingest';
  const caja = el('div', { clase: 'secreto' }, [
    el('label', { texto: 'httpPostUrl' }),
    el('input', { readonly: true, value: url, id: 'sec-url' }),
    el('label', { texto: 'ingestToken' }),
    el('input', { readonly: true, value: r.token, id: 'sec-token' }),
  ]);
  modal('Credencial emitida', [
    nota(r.aviso, 'aviso'),
    caja,
    nota('Ese par es lo que se provisiona en el router: con set:prov desde la app de ' +
         'campo (el flasher solo graba el binario de fábrica).', 'info'),
  ], [
    { texto: 'Copiar token', clase: 'btn', accion: () => {
      const i = document.getElementById('sec-token');
      i.select();
      navigator.clipboard.writeText(i.value)
        .then(() => aviso('Token copiado al portapapeles.'))
        .catch(() => aviso('No se ha podido copiar: selecciónalo a mano.', 'error'));
    } },
    { texto: 'Ya lo he guardado', clase: 'btn-ghost', accion: (cerrar) => {
      cerrar();
      A.recarga();
    } },
  ], true);
}

// =====================================================================
// Vista: PROVISIÓN
// =====================================================================
async function vistaProvision() {
  const { networks } = await pide('/api/networks' + A.qSitio());
  REDES = networks;

  const filas = networks.filter((r) => !r.archived_at).map((r) => {
    const tr = el('tr');
    tr.appendChild(el('td', {}, [el('code', { texto: r.slug })]));
    tr.appendChild(el('td', { texto: r.name }));
    tr.appendChild(el('td', { clase: 'num', texto: String(r.nodes) }));
    const acc = el('td', { clase: 'acciones' });
    acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'ver-provision',
      dataSlug: r.slug, texto: 'Historial' }));
    acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'generar-provision',
      dataSlug: r.slug, texto: 'Generar paquete' }));
    tr.appendChild(acc);
    return tr;
  });

  pinta([bloque('Paquete de provisión', [
    nota('El paquete lleva la lista de nodos de la red, la URL de ingesta y UN TOKEN ' +
         'POR ROUTER, en claro: trátalo como un secreto y bórralo cuando los tokens ' +
         'estén cargados. OJO: el flasher actual NO lo importa (graba un binario único ' +
         'de fábrica); la provisión del nodo la asigna la app de campo.', 'aviso'),
    nota('NO lleva la clave de malla: esa nunca pasa por la plataforma, porque de ' +
         'ella se deriva el código de emparejamiento que abre los postes.', 'info'),
    filas.length ? tabla(['Red', 'Nombre', 'Nodos', ''], filas)
                 : nota('No hay redes activas.', 'info'),
    el('div', { id: 'panel-provision' }),
  ])]);
}

// =====================================================================
// Vistas simples: auditoría y consumo
// =====================================================================
async function vistaAuditoria() {
  const { entries } = await pide('/api/audit?limit=200');
  const filas = entries.map((e) => {
    const tr = el('tr');
    tr.appendChild(el('td', { texto: fmtFecha(e.ts) }));
    tr.appendChild(el('td', { texto: e.event }));
    tr.appendChild(el('td', { texto: e.actor_email || '—' }));
    tr.appendChild(el('td', { texto: e.ip || '—' }));
    tr.appendChild(el('td', {}, [el('code', { clase: 'detalle',
      texto: JSON.stringify(e.detail) })]));
    return tr;
  });
  pinta([bloque('Auditoría del cliente', [
    nota('Acciones de personas sobre este cliente. Es suya: ningún otro cliente la ve.',
         'info'),
    filas.length ? tabla(['Cuándo', 'Evento', 'Quién', 'IP', 'Detalle'], filas)
                 : nota('Sin entradas.', 'info'),
  ])]);
}

async function vistaConsumo() {
  const d = await pide('/api/usage?days=30');
  const filas = (d.diario || []).map((x) => {
    const tr = el('tr');
    tr.appendChild(el('td', { texto: String(x.day).slice(0, 10) }));
    tr.appendChild(el('td', { clase: 'num', texto: String(x.uplinks) }));
    tr.appendChild(el('td', { clase: 'num', texto: String(x.events_new) }));
    tr.appendChild(el('td', { clase: 'num', texto: String(x.rejected) }));
    return tr;
  });
  const dl = el('dl', { clase: 'datos' });
  dl.appendChild(el('dt', { texto: 'Nodos' }));
  dl.appendChild(el('dd', { texto: String(d.nodos) }));
  dl.appendChild(el('dt', { texto: 'Muestras de telemetría' }));
  dl.appendChild(el('dd', { texto: String(d.almacen.muestras) }));
  dl.appendChild(el('dt', { texto: 'Eventos' }));
  dl.appendChild(el('dd', { texto: String(d.almacen.eventos) }));
  dl.appendChild(el('dt', { texto: 'Mensajes registrados' }));
  dl.appendChild(el('dd', { texto: String(d.almacen.uplinks) }));

  pinta([
    bloque('Consumo', [dl]),
    bloque('Últimos 30 días', [
      filas.length ? tabla(['Día', 'Mensajes', 'Eventos nuevos', 'Rechazados'], filas)
                   : nota('Sin actividad registrada.', 'info'),
    ]),
  ]);
}

// =====================================================================
// Acciones delegadas (nada de onclick= en el marcado: la CSP no lleva
// 'unsafe-inline' en script-src y eso es lo que la hace servir de algo)
// =====================================================================
function muestraProvision(slug, r) {
  const texto = JSON.stringify({ ...r, _panel: undefined }, null, 2);
  const blob = new Blob([texto], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const enlace = el('a', { clase: 'btn', href: url,
    download: `provision-${SESION.tenant.slug}-${slug}.json`,
    texto: 'Descargar el paquete' });

  const anteriores = (r._panel && r._panel.credencialesAnteriores) || [];
  const listaAnt = anteriores.length
    ? el('ul', { clase: 'lista' }, anteriores.map((c) => el('li', {
        texto: `${c.label} · router ${c.nodeAddr == null ? '—' : '#' + c.nodeAddr} · ` +
               `${c.prefijo}… · ${c.ultimoUso ? 'último uso ' + fmtTime(c.ultimoUso)
                                              : 'nunca usada'}` })))
    : null;

  modal(`Paquete de provisión · ${slug}`, [
    nota(r.aviso, 'aviso'),
    r._panel && r._panel.sinRouters ? nota(r._panel.aviso, 'aviso') : null,
    el('p', { texto: `${r.meta.nodos} nodo(s), ${r.meta.routers} router(s). ` +
                     `Huella ${r.meta.huella}.` }),
    enlace,
    listaAnt ? el('div', {}, [
      el('h3', { texto: 'Credenciales que siguen vivas' }),
      nota(r._panel.aviso, 'info'),
      listaAnt,
    ]) : null,
  ].filter(Boolean), [
    { texto: 'Cerrar', clase: 'btn-ghost', accion: (cerrar) => {
      URL.revokeObjectURL(url);
      cerrar();
    } },
  ], true);
}

// =====================================================================
// Armazón: sesión, rail y router de hash
// =====================================================================
// Pinta la vista de la sección activa. El contenedor se busca en cada
// llamada: el armazón lo muestra y lo oculta, pero es siempre el mismo nodo.
function pinta(hijos) {
  const caja = vaciar(document.getElementById('vista'));
  for (const h of [].concat(hijos)) if (h) caja.appendChild(h);
}

// =====================================================================
// Vista: PLANTILLAS
//
// El catalogo del proveedor y las propias. ANDAMIO: se aplican al crear un
// emplazamiento (o a uno existente) y ahi acaba su relacion; nadie cambia
// un umbral de un monte desde una plantilla.
// =====================================================================
async function vistaPlantillas(params) {
  const [{ templates }, sitios] = await Promise.all([
    pide('/api/templates'),
    pide('/api/sites').catch(() => ({ sites: [] })),
  ]);

  // Filtro por URL (submenu del rail): ?origen=catalogo|propias
  const origen = params ? params.get('origen') || '' : '';
  const lista = templates.filter((t) =>
    !origen || (origen === 'catalogo' ? !!t.del_catalogo : !t.del_catalogo));

  const filas = lista.map((t) => {
    const tr = el('tr');
    tr.appendChild(el('td', {}, [
      el('code', { texto: t.slug }),
      t.del_catalogo ? etiqueta('catálogo', 'dim') : etiqueta('propia', 'ok'),
    ]));
    tr.appendChild(el('td', { texto: t.name }));
    const pp = t.resumen ? t.resumen.porPapel : {};
    tr.appendChild(el('td', { texto:
      [pp.sensor && `${pp.sensor} sensor(es)`, pp.repeater && `${pp.repeater} rep.`,
       pp.router && `${pp.router} router(s)`].filter(Boolean).join(', ') || '—' }));
    tr.appendChild(el('td', { clase: 'num',
      texto: t.resumen ? String(t.resumen.camaras) : '—' }));
    tr.appendChild(el('td', { clase: 'num', texto: String(t.usos || 0) }));

    const acc = el('td', { clase: 'acciones' });
    if (puede(SESION.role, 'plantilla.aplicar')) {
      acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'aplicar-plantilla',
        dataSlug: t.slug, dataNombre: t.name, texto: 'Aplicar a un sitio' }));
    }
    if (puede(SESION.role, 'plantilla.crear')) {
      acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'duplicar-plantilla',
        dataSlug: t.slug, texto: 'Duplicar' }));
      if (!t.del_catalogo) {
        acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado',
          dataAccion: 'archivar-plantilla', dataSlug: t.slug, texto: 'Archivar' }));
      }
    }
    tr.appendChild(acc);
    return tr;
  });

  pinta([
    bloque('Plantillas de emplazamiento', [
      nota('Una plantilla monta el ANDAMIO de un sitio de una vez: redes, nodos ' +
           'planificados y huecos de cámara. Se aplica y se desentiende: editar la ' +
           'plantilla después no cambia ningún sitio ya montado, a propósito — ' +
           'propagar un umbral a un monte que alguien ajustó a mano rompería cosas ' +
           'en silencio.', 'info'),
      nota('Lo que una plantilla NO trae, porque se levanta delante del poste: ' +
           'posiciones GPS, calibración de cámaras, clave de malla y tokens de ' +
           'ingesta.', 'aviso'),
      origen
        ? el('p', { clase: 'dim' }, [
            el('span', {
              texto: `Filtro: ${origen === 'catalogo' ? 'del catálogo' : 'propias'} (${lista.length}) · `,
            }),
            el('a', { href: '#/plantillas', texto: 'quitar' }),
          ])
        : null,
      lista.length
        ? tabla(['Slug', 'Nombre', 'Nodos', 'Cámaras', 'Usos', ''], filas)
        : nota(origen ? 'Ninguna plantilla con ese filtro.' : 'Ninguna plantilla.', 'info'),
    ]),
  ]);

  // Guarda los sitios para el dialogo de "aplicar a un sitio".
  vistaPlantillas._sitios = (sitios.sites || []).filter((x) => !x.archived_at);
}

// =====================================================================
// Acciones. UN objeto compartido: el armazon despacha contra la seccion
// activa, y cada accion solo existe en el DOM de la suya.
// =====================================================================

// Red y numero del nodo activos, sacados del hash #/nodos/<red>/<addr>.
function ctxNodo() {
  const m = /^#\/nodos\/([^/?]+)\/(\d+)/.exec(window.location.hash);
  const red = m ? decodeURIComponent(m[1]) : '';
  return { red, addr: m ? m[2] : '',
           q: red ? '?network=' + encodeURIComponent(red) : '' };
}

// ---------------------------------------------------------------------
// Custodia de la frase de paso de una red.
//
// Es la pantalla mas delicada del panel: de la frase sale la clave de malla,
// y con la clave de malla se pueden forjar tramas, o sea inyectar una alarma
// de incendio falsa y silenciar una verdadera (server/escrow.js lo explica
// entero).
//
// Tres reglas que esta pantalla NO puede relajar:
//   1. La frase NUNCA se pinta al abrir. Verla es una accion aparte, con
//      motivo obligatorio, y queda registrada.
//   2. El registro de accesos se ensena SIEMPRE. El valor de la custodia no
//      es que el proveedor no pueda leer la clave: es que si la lee, se ve.
//   3. Retirar la copia se confirma ESCRIBIENDO el slug de la red, no con un
//      si/no: sin la frase custodiada, una red que se pierde no se
//      reconstruye sin subir a cada poste con un cable.
//
// El estado se pide a /escrow/estado (que no devuelve la frase y no registra
// nada); pedir la frase para saber si existe habria llenado el registro de
// lecturas que nadie pidio.
// ---------------------------------------------------------------------
function tablaAccesos(accesos) {
  const ACCION = { store: 'guardada', rotate: 'sustituida', read: 'LEÍDA', delete: 'retirada' };
  const filas = (accesos || []).map((a) => {
    const tr = el('tr', { clase: a.action === 'read' ? 'fila-alarma' : '' });
    tr.appendChild(el('td', { texto: fmtFecha(a.ts) }));
    tr.appendChild(el('td', {}, [etiqueta(ACCION[a.action] || a.action,
      a.action === 'read' ? 'warn' : a.action === 'delete' ? 'alarm' : 'ok')]));
    tr.appendChild(el('td', {}, [
      el('span', { texto: a.actor_email }),
      a.by_provider ? etiqueta('proveedor', 'warn') : null,
      el('small', { clase: 'ayuda', texto: a.actor_role || '' }),
    ]));
    tr.appendChild(el('td', { texto: a.reason || '—' }));
    tr.appendChild(el('td', {}, [el('code', { texto: a.ip || '—' })]));
    return tr;
  });
  return filas.length
    ? tabla(['Cuándo', 'Qué', 'Quién', 'Motivo', 'Desde'], filas)
    : nota('Todavía no hay ningún acceso registrado en esta red.', 'info');
}

async function panelCustodia(slug, nombre) {
  const [estado, accesos] = await Promise.all([
    pide(`/api/networks/${encodeURIComponent(slug)}/escrow/estado`),
    pide(`/api/networks/${encodeURIComponent(slug)}/escrow/accesos`)
      .catch(() => ({ accesos: [] })),
  ]);

  const hijos = [];

  if (!estado.servidorPreparado) {
    // Falla cerrado y se dice: sin ESCROW_KEY el servidor no puede guardar
    // nada, y prometer una copia que no existe es peor que no ofrecerla.
    hijos.push(nota('Este servidor NO tiene la custodia configurada (falta ESCROW_KEY en su ' +
      'entorno), así que no puede guardar ni recuperar ninguna frase. Lo que se vea aquí ' +
      'es sólo el registro de accesos.', 'error'));
  }

  const dl = el('dl', { clase: 'datos' });
  const d = (k, v) => { dl.appendChild(el('dt', { texto: k }));
    dl.appendChild(typeof v === 'string' ? el('dd', { texto: v }) : el('dd', {}, [v])); };
  if (estado.existe) {
    d('Copia guardada', 'sí');
    d('Nombre de malla', estado.netName || '—');
    // La huella son 4 hex que identifican QUE clave es, no la clave: es lo
    // que permite comprobar que la copia corresponde a la red que hay en el
    // monte sin sacar la frase de su sobre.
    d('Huella de la clave', el('code', { texto: estado.netFingerprint || '—' }));
    d('Guardada', fmtFecha(estado.guardadaEl));
    if (estado.actualizadaEl && estado.actualizadaEl !== estado.guardadaEl) {
      d('Sustituida', fmtFecha(estado.actualizadaEl));
    }
    d('Procedencia', estado.procedencia === 'web' ? 'guardada desde el panel'
      : estado.procedencia === 'app' ? 'guardada desde la app de campo'
      : estado.procedencia || '—');
  } else {
    d('Copia guardada', 'no');
  }
  hijos.push(dl);

  if (!estado.existe) {
    hijos.push(nota('Esta red no tiene copia de su frase de paso. Si se pierde, recuperar la ' +
      'red significa subir a cada poste con un cable. Guardarla aquí es una decisión con dos ' +
      'filos: protege de esa pérdida y a la vez añade un sitio del que robarla, y por eso ' +
      'está cifrada con una clave que vive en el entorno del servidor y nunca en la base.',
      'aviso'));
  }

  const gestiona = puede(SESION.role, 'escrow.gestionar') && estado.servidorPreparado;

  // --- ver la frase: accion deliberada, con motivo y registrada ---------
  if (estado.existe && gestiona) {
    hijos.push(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'custodia-ver',
      dataSlug: slug, dataNombre: nombre, texto: 'Ver la frase de paso' }));
  }

  // --- guardar o sustituir ---------------------------------------------
  if (gestiona) {
    const f = el('form', { clase: 'form', id: 'form-custodia' });
    f.appendChild(campo({ nombre: 'netName', etiqueta: 'Nombre de malla',
      valor: estado.netName || '', pista: 'RCR-NORTE',
      ayuda: 'El mismo que lleva el firmware. Máximo 16 caracteres.' }));
    f.appendChild(campo({ nombre: 'netFingerprint', etiqueta: 'Huella (4 hex)',
      valor: estado.netFingerprint || '', pista: 'A3F1',
      ayuda: 'La que muestra el nodo en su pantalla. Sirve para comprobar que esta frase ' +
             'es la de ESTA red.' }));
    f.appendChild(campo({ nombre: 'passphrase', etiqueta: 'Frase de paso', tipo: 'password',
      ayuda: '8 a 63 caracteres ASCII imprimible, los mismos límites que el firmware. ' +
             'Con acentos, el móvil puede entregarla en dos codificaciones y PBKDF2 daría ' +
             'dos claves distintas.' }));
    f.appendChild(campo({ nombre: 'reason', etiqueta: 'Motivo',
      pista: estado.existe ? 'rotación anual de la clave' : 'alta de la red' }));
    f.appendChild(el('button', { type: 'submit', clase: 'btn',
      texto: estado.existe ? 'Sustituir la frase guardada' : 'Guardar la frase' }));
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const v = valores(f);
      // La frase se lee del elemento, no de valores(): valores() recorta los
      // extremos y una frase con un espacio final se guardaria distinta de la
      // que el nodo espera.
      const frase = f.elements.passphrase.value;
      if (!frase) return aviso('Escribe la frase de paso.', 'error');
      if (!v.reason) return aviso('El motivo es obligatorio: queda en el registro.', 'error');
      if (estado.existe && !window.confirm(
        `Sustituir la frase guardada de "${nombre}"?\n\n` +
        'La copia anterior se pierde. Si la que escribes no es la que llevan los nodos, ' +
        'la custodia dejará de servir para recuperar esta red.')) return;
      try {
        const r = await pide(`/api/networks/${encodeURIComponent(slug)}/escrow`, {
          method: 'PUT',
          cuerpo: { passphrase: frase, netName: v.netName,
                    netFingerprint: v.netFingerprint, source: 'web', reason: v.reason } });
        aviso(r.accion === 'rotate' ? 'Frase sustituida.' : 'Frase guardada bajo custodia.');
        await panelCustodia(slug, nombre);
      } catch (e) { aviso(e.message, 'error'); }
    });
    hijos.push(bloque(estado.existe ? 'Sustituir la frase' : 'Guardar la frase', [f]));
  }

  // --- registro de accesos: siempre -------------------------------------
  hijos.push(bloque('Quién ha tocado esta custodia', [
    tablaAccesos(accesos.accesos),
    nota('Este registro no se puede editar ni borrar, ni por el proveedor: la tabla no ' +
         'tiene concedidos UPDATE ni DELETE. Es lo que convierte «el proveedor puede leer ' +
         'mi clave» en «puede, y yo lo veo».', 'info'),
  ]));

  const acciones = [];
  if (estado.existe && gestiona) {
    acciones.push({ texto: 'Retirar la custodia', clase: 'btn-mini btn-cuidado',
      accion: async () => { await retiraCustodia(slug, nombre); } });
  }
  acciones.push({ texto: 'Cerrar', accion: (cerrar) => cerrar() });
  A.panel(`Custodia · ${nombre}`, hijos, acciones);
}

// Ver la frase. Motivo obligatorio, aviso antes y no se queda en pantalla: se
// muestra en un dialogo que hay que cerrar.
async function verFrase(slug, nombre) {
  const f = el('form', { clase: 'form', id: 'form-ver-frase' });
  f.appendChild(campo({ nombre: 'motivo', etiqueta: 'Motivo de la consulta',
    pista: 'sustitución de la placa del nodo 3',
    ayuda: 'Obligatorio. Se guarda junto a tu nombre, tu IP y la hora, y lo ve el cliente.' }));
  modal(`Ver la frase de "${nombre}"`, [
    nota('Vas a ver un secreto con el que se puede hablar con la malla: forjar una alarma ' +
         'de incendio o silenciar una verdadera. Este acceso queda REGISTRADO y es visible ' +
         'para el cliente.', 'aviso'),
    f,
  ], [
    { texto: 'Ver la frase', clase: 'btn btn-cuidado', accion: async (cerrar) => {
      const motivo = f.elements.motivo.value.trim();
      if (!motivo) return aviso('El motivo es obligatorio.', 'error');
      try {
        const r = await pide(`/api/networks/${encodeURIComponent(slug)}/escrow?motivo=` +
                             encodeURIComponent(motivo));
        cerrar();
        modal(`Frase de paso · ${r.netName}`, [
          el('p', {}, [el('code', { clase: 'clave-en-claro', texto: r.passphrase })]),
          el('dl', { clase: 'datos' }, [
            el('dt', { texto: 'Huella' }), el('dd', {}, [el('code', { texto: r.netFingerprint })]),
            el('dt', { texto: 'Guardada' }), el('dd', { texto: fmtFecha(r.guardadaEl) }),
          ]),
          nota(r.aviso, 'aviso'),
        ], [
          { texto: 'Copiar', clase: 'btn-mini', accion: async () => {
            // El portapapeles solo existe en contexto seguro (https o
            // localhost). Si no está, se dice en vez de fallar en silencio.
            try {
              await navigator.clipboard.writeText(r.passphrase);
              aviso('Copiada al portapapeles.');
            } catch (e) {
              aviso('Este navegador no permite copiar aquí: selecciónala a mano.', 'aviso');
            }
          } },
          { texto: 'Cerrar', clase: 'btn', accion: (cerrar2) => { cerrar2(); } },
        ], true);
      } catch (e) { aviso(e.message, 'error'); }
    } },
    { texto: 'Cancelar', accion: (cerrar) => cerrar() },
  ]);
}

// Retirar la custodia: irreversible, y se confirma ESCRIBIENDO el slug. Un
// si/no se pulsa sin leer; escribir el nombre obliga a mirar qué red es.
async function retiraCustodia(slug, nombre) {
  const f = el('form', { clase: 'form', id: 'form-retirar-custodia' });
  f.appendChild(campo({ nombre: 'confirma', etiqueta: `Escribe "${slug}" para confirmar` }));
  f.appendChild(campo({ nombre: 'motivo', etiqueta: 'Motivo',
    pista: 'el cliente pide que no guardemos su clave' }));
  modal(`Retirar la custodia de "${nombre}"`, [
    nota('Es IRREVERSIBLE. La plataforma dejará de tener copia de la frase de esta red: si ' +
         'se pierde, recuperarla significa subir a cada poste con un cable. El registro de ' +
         'accesos NO se borra: queda constancia de que la copia se retiró.', 'error'),
    f,
  ], [
    { texto: 'Retirar la custodia', clase: 'btn btn-cuidado', accion: async (cerrar) => {
      if (f.elements.confirma.value.trim() !== slug) {
        return aviso(`Escribe exactamente "${slug}" para confirmar.`, 'error');
      }
      const motivo = f.elements.motivo.value.trim();
      if (!motivo) return aviso('El motivo es obligatorio: queda en el registro.', 'error');
      try {
        await pide(`/api/networks/${encodeURIComponent(slug)}/escrow?motivo=` +
                   encodeURIComponent(motivo), { method: 'DELETE' });
        aviso('Custodia retirada.');
        cerrar();
        A.cerrarPanel();
      } catch (e) { aviso(e.message, 'error'); }
    } },
    { texto: 'Cancelar', accion: (cerrar) => cerrar() },
  ]);
}

const ACCIONES = {
  'custodia': async (b) => { await panelCustodia(b.dataset.slug, b.dataset.nombre); },
  'custodia-ver': async (b) => { await verFrase(b.dataset.slug, b.dataset.nombre); },
  // Cambiar el estado de servicio de un emplazamiento. Se hace en un dialogo y
  // no con un desplegable suelto en la tabla: pasar una instalacion a
  // "operativo" sella su fecha de puesta en servicio (el servidor pone
  // commissioned_at la primera vez) y eso es una afirmacion contractual, no un
  // ajuste de pantalla.
  'servicio-sitio': async (b) => {
    const actual = b.dataset.estado;
    const f = el('form', { clase: 'form', id: 'form-servicio' });
    f.appendChild(campo({ nombre: 'serviceStatus', etiqueta: 'Estado de servicio',
      tipo: 'select', valor: actual,
      opciones: Object.entries(SERVICIO).map(([v, x]) => ({ valor: v, texto: x.texto })) }));
    modal(`Servicio de "${b.dataset.nombre}"`, [
      nota('Es el estado de la INSTALACIÓN, no de sus postes. Al pasar a «operativo» se ' +
           'sella la fecha de puesta en servicio si todavía no la tenía; volver atrás no ' +
           'la borra, porque la aceptación ya ocurrió.', 'info'),
      f,
    ], [
      { texto: 'Guardar', clase: 'btn', accion: async (cerrar) => {
        try {
          await pide(`/api/sites/${encodeURIComponent(b.dataset.slug)}`, {
            method: 'PATCH', cuerpo: { serviceStatus: f.elements.serviceStatus.value } });
          aviso('Estado de servicio actualizado.');
          cerrar();
          A.recarga();
        } catch (e) { aviso(e.message, 'error'); }
      } },
      { texto: 'Cancelar', accion: (cerrar) => cerrar() },
    ]);
  },
  'borrar-sitio': async (b) => {
    if (!window.confirm(`Borrar el emplazamiento "${b.dataset.nombre}"?\n\n` +
      'Sólo se puede porque no tiene ninguna red colgando.')) return;
    await pide(`/api/sites/${encodeURIComponent(b.dataset.slug)}`, { method: 'DELETE' });
    aviso('Emplazamiento borrado.');
    await A.cargaSitios();
    A.recarga();
  },

  'archivar-red': async (b) => {
    if (!window.confirm(
      `Archivar la red "${b.dataset.nombre}".\n\n` +
      'Se REVOCARÁN sus credenciales de ingesta: sus routers dejarán de poder subir ' +
      'inmediatamente y sus postes desaparecerán del mapa.\n\n' +
      'El histórico de alertas se conserva entero.\n\n¿Continuar?')) return;
    const r = await pide(`/api/networks/${encodeURIComponent(b.dataset.slug)}/archive`,
                         { cuerpo: { undo: false } });
    aviso(r.aviso, 'aviso');
    A.recarga();
  },

  'desarchivar-red': async (b) => {
    const r = await pide(`/api/networks/${encodeURIComponent(b.dataset.slug)}/archive`,
                         { cuerpo: { undo: true } });
    aviso(r.aviso, 'aviso');
    A.recarga();
  },

  'estado-nodo': async (b) => {
    const { addr, q } = ctxNodo();
    await pide(`/api/nodes/${addr}/status${q}`, { cuerpo: { status: b.dataset.estado } });
    aviso('Estado cambiado.');
    A.recarga();
  },

  'retirar-nodo': async () => {
    const { addr, q } = ctxNodo();
    if (!window.confirm(
      `Retirar el nodo #${addr}.\n\nDesaparecerá del mapa y de las listas. Su ` +
      'histórico de alertas y telemetría se conserva: retirar no borra nada.\n\n' +
      'Si el poste sigue instalado y emitiendo, sus mensajes se seguirán aceptando ' +
      '(no se pierde una alarma) pero aparecerán marcados como contradicción.\n\n' +
      '¿Continuar?')) return;
    await pide(`/api/nodes/${addr}/retire${q}`, { cuerpo: { undo: false } });
    aviso('Nodo retirado.');
    A.recarga();
  },

  'restaurar-nodo': async () => {
    const { addr, q } = ctxNodo();
    await pide(`/api/nodes/${addr}/retire${q}`, { cuerpo: { undo: true } });
    aviso('Nodo restaurado.');
    A.recarga();
  },

  'borrar-nodo': async () => {
    const { addr, q } = ctxNodo();
    if (!window.confirm(
      `Borrar el nodo #${addr}.\n\nSolo se puede porque nunca ha emitido y no tiene ` +
      'histórico: es deshacer un error de planificación, no dar de baja un poste.\n\n' +
      '¿Continuar?')) return;
    await pide(`/api/nodes/${addr}${q}`, { method: 'DELETE' });
    aviso('Nodo borrado.');
    A.navega('#/nodos');
  },

  'anadir-camara': async () => {
    const { addr, q } = ctxNodo();
    const cam = window.prompt('Número de cámara (1..4):', '1');
    if (!cam) return;
    const r = await pide(`/api/nodes/${addr}/cameras${q}`,
                         { cuerpo: { cameraId: Number(cam) } });
    aviso(r.aviso || 'Cámara añadida.', 'aviso');
    A.recarga();
  },

  'borrar-camara': async (b) => {
    const { addr, q } = ctxNodo();
    if (!window.confirm(`Quitar la cámara ${b.dataset.cam} del nodo #${addr}?`)) return;
    const r = await pide(`/api/nodes/${addr}/cameras/${b.dataset.cam}${q}`,
                         { method: 'DELETE' });
    aviso(r.aviso || 'Cámara quitada.', 'aviso');
    A.recarga();
  },

  'revocar': async (b) => {
    // La confirmacion NOMBRA lo que se queda sin subida. Un "¿seguro?" no
    // dice nada: revocar la credencial equivocada deja un despliegue mudo.
    const quien = b.dataset.nodo
      ? `el router #${b.dataset.nodo} de la red "${b.dataset.red}"`
      : `toda la red "${b.dataset.red}"`;
    if (!window.confirm(
      `Revocar esta credencial dejará a ${quien} SIN PODER SUBIR, desde ya.\n\n` +
      'Sus alarmas de incendio dejarán de llegar hasta que se provisione una nueva ' +
      'en el hierro.\n\n¿Continuar?')) return;
    const r = await pide(`/api/ingest-credentials/${b.dataset.id}/revoke`, { cuerpo: {} });
    aviso(r.aviso, 'aviso');
    A.recarga();
  },

  'generar-provision': async (b) => {
    const slug = b.dataset.slug;
    if (!window.confirm(
      `Generar el paquete de provisión de "${slug}".\n\n` +
      'Se emitirán credenciales NUEVAS para cada router de la red. Las anteriores NO ' +
      'se revocan: los routers que ya están en el monte siguen subiendo con las ' +
      'suyas hasta que los reflashees.\n\n¿Continuar?')) return;
    const r = await pide(`/api/networks/${encodeURIComponent(slug)}/provision`);
    muestraProvision(slug, r);
  },

  'ver-provision': async (b) => {
    const r = await pide(
      `/api/networks/${encodeURIComponent(b.dataset.slug)}/provision-history`);
    const filas = (r.packages || []).map((p) => {
      const tr = el('tr');
      tr.appendChild(el('td', { texto: fmtFecha(p.generado_en) }));
      tr.appendChild(el('td', { texto: p.por || '—' }));
      tr.appendChild(el('td', { clase: 'num', texto: String(p.nodos) }));
      tr.appendChild(el('td', { clase: 'num', texto: String(p.credenciales) }));
      tr.appendChild(el('td', {}, [el('code', { texto: p.huella || '—' })]));
      return tr;
    });
    const caja = vaciar(document.getElementById('panel-provision'));
    caja.appendChild(bloque(`Paquetes generados · ${b.dataset.slug}`, [
      filas.length ? tabla(['Cuándo', 'Quién', 'Nodos', 'Credenciales', 'Huella'], filas)
                   : nota('Nunca se ha generado un paquete para esta red.', 'info'),
    ]));
  },

  'aplicar-plantilla': async (b) => {
    const sitios = vistaPlantillas._sitios || [];
    if (!sitios.length) return aviso('No hay ningún emplazamiento activo.', 'error');
    const lista = sitios.map((x, i) => `${i + 1}. ${x.name} (${x.slug})`).join('\n');
    const eleccion = window.prompt(
      `Aplicar "${b.dataset.nombre}" ¿a qué emplazamiento?\n\n${lista}\n\n` +
      'Escribe el número:', '1');
    if (!eleccion) return;
    const sitio = sitios[Number(eleccion) - 1];
    if (!sitio) return aviso('Ese número no está en la lista.', 'error');
    const r = await pide(`/api/sites/${encodeURIComponent(sitio.slug)}/apply-template`,
                         { cuerpo: { template: b.dataset.slug } });
    aviso(r.aviso, 'aviso');
    A.navega('#/nodos?site=' + encodeURIComponent(sitio.slug));
  },

  'duplicar-plantilla': async (b) => {
    const slug = window.prompt('Slug de la copia (minúsculas, dígitos y guiones):',
                               b.dataset.slug + '-propia');
    if (!slug) return;
    await pide(`/api/templates/${encodeURIComponent(b.dataset.slug)}/duplicate`,
               { cuerpo: { slug } });
    aviso('Plantilla duplicada: ya puedes editarla.');
    A.recarga();
  },

  'archivar-plantilla': async (b) => {
    if (!window.confirm(`Archivar la plantilla "${b.dataset.slug}"?\n\nLos sitios ya ` +
      'montados con ella no se tocan: la plantilla es andamio, no vínculo.')) return;
    await pide(`/api/templates/${encodeURIComponent(b.dataset.slug)}`, { method: 'DELETE' });
    aviso('Plantilla archivada.');
    A.recarga();
  },
};

// =====================================================================
// Registro de las secciones en el armazon
// =====================================================================
A.registra({
  id: 'nodos', titulo: 'Dispositivos', ambitoSitio: true, acciones: ACCIONES,
  submenu: [
    { titulo: 'Todos los dispositivos', hash: '#/nodos' },
    { titulo: 'Activos', hash: '#/nodos?estado=active' },
    { titulo: 'Planificados', hash: '#/nodos?estado=planned' },
    { titulo: 'En mantenimiento', hash: '#/nodos?estado=maintenance' },
    { titulo: 'Sin ficha', hash: '#/nodos?estado=sin-ficha' },
    { titulo: 'Cámaras sin calibrar', hash: '#/nodos?estado=sin-calibrar' },
    { titulo: 'Retirados', hash: '#/nodos?estado=retired' },
  ],
  async monta(caja, ctx) {
    prepara(ctx);
    if (ctx.ruta.length >= 3) {
      await vistaNodo(decodeURIComponent(ctx.ruta[1]), ctx.ruta[2]);
    } else {
      await vistaNodos(ctx.params);
    }
  },
});

A.registra({
  id: 'redes', titulo: 'Emplazamientos y redes', ambitoSitio: true, acciones: ACCIONES,
  async monta(caja, ctx) { prepara(ctx); await vistaRedes(); },
});

A.registra({
  id: 'plantillas', titulo: 'Plantillas', ambitoSitio: false, acciones: ACCIONES,
  submenu: [
    { titulo: 'Todas', hash: '#/plantillas' },
    { titulo: 'Del catálogo', hash: '#/plantillas?origen=catalogo' },
    { titulo: 'Propias del cliente', hash: '#/plantillas?origen=propias' },
  ],
  async monta(caja, ctx) { prepara(ctx); await vistaPlantillas(ctx.params); },
});

A.registra({
  id: 'credenciales', titulo: 'Credenciales', necesita: 'credencial.ver',
  ambitoSitio: true, acciones: ACCIONES,
  submenu: [
    { titulo: 'Todas', hash: '#/credenciales' },
    { titulo: 'Activas', hash: '#/credenciales?estado=activas' },
    { titulo: 'Nunca usadas', hash: '#/credenciales?estado=sin-uso' },
    { titulo: 'Revocadas', hash: '#/credenciales?estado=revocadas' },
  ],
  async monta(caja, ctx) { prepara(ctx); await vistaCredenciales(ctx.params); },
});

A.registra({
  id: 'provision', titulo: 'Provisión', necesita: 'provision.generar',
  ambitoSitio: true, acciones: ACCIONES,
  async monta(caja, ctx) { prepara(ctx); await vistaProvision(); },
});

A.registra({
  id: 'auditoria', titulo: 'Auditoría', necesita: 'auditoria.ver',
  ambitoSitio: false, acciones: {},
  async monta(caja, ctx) { prepara(ctx); await vistaAuditoria(); },
});

A.registra({
  id: 'consumo', titulo: 'Consumo', necesita: 'consumo.ver',
  ambitoSitio: false, acciones: {},
  async monta(caja, ctx) { prepara(ctx); await vistaConsumo(); },
});
})();
