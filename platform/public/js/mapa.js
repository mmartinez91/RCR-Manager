'use strict';
// Envuelto en un IIFE: estos ficheros son scripts PLANOS y comparten el
// ambito global. Sin el cierre, los `const` destructurados de window.RCR
// (el, pide, esc...) colisionan entre ficheros y el segundo script muere
// con "Identifier has already been declared" antes de ejecutar nada.
(() => {

// =====================================================================
// Sección del mapa: nodos por estado, foco estimado y triangulación.
//
// Viene de dashboard.js y arregla dos cosas del camino de la alarma:
//
//  1. LOS MARCADORES SE ACTUALIZAN, NO SE RECREAN. La versión anterior
//     hacía clearLayers() en cada refresco de 5 s y volvía a crear todos
//     los marcadores. Como el popup vive dentro del marcador, al quitarlo
//     se cerraba: un operador abría la alarma, empezaba a leer la distancia
//     y el rumbo al foco, y a los cinco segundos se le cerraba en la cara
//     —con el botón de acusar recibo dentro—.
//
//  2. EL DETALLE VA AL PANEL LATERAL DEL ARMAZÓN, no a un popup de
//     Leaflet. Un panel del armazón no lo destruye ningún refresco.
//
// Y LO QUE NO HACE, A PROPÓSITO: el emplazamiento activo NO filtra las
// alarmas. Reencuadra el mapa y atenúa los nodos de otros sitios, pero un
// fuego de otro monte se pinta igual y con su nombre al lado. En UniFi
// elegir sitio oculta el resto; aquí eso sería perder un incendio.
// =====================================================================

const RM = window.RCR;
const { el, vaciar, esc, fmtTime, pide, puede, aviso, nota } = RM;

// Etiquetas de dominio compartidas (comun.js): una correccion de texto no
// puede tener que hacerse en dos ficheros.
const ROLE_NAME = RM.ROL_NODO;
const ALARM_TYPE = RM.TIPO_ALARMA_NUM;
const KIND_NAME = RM.TIPO_EVENTO;
const LEVEL_NAME = RM.NIVEL_SALUD;

let mapa = null;
let capaNodos = null;
let capaFuegos = null;
let capaTri = null;
// Índices para actualizar en sitio en vez de recrear.
const marcadorNodo = new Map();     // node key -> {marcador, nivel}
const capaAlerta = new Map();       // alert id -> {foco, linea, circulo}
let encuadrado = false;
let ctxArmazon = null;

function clave(n) { return `${n.network}/${n.id}`; }

// ---------------------------------------------------------------------
// Inicialización perezosa: sólo cuando se muestra la sección por primera
// vez. Leaflet mide el contenedor al inicializar, y uno oculto mide 0×0.
// ---------------------------------------------------------------------
function inicia() {
  if (mapa) return;
  mapa = L.map('map', { zoomControl: true }).setView([41.425, 2.106], 13);

  const bases = {
    'OpenStreetMap': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap',
    }),
    'Topográfico': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17, attribution: '&copy; OpenTopoMap (CC-BY-SA)',
    }),
    'Satélite': L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, attribution: 'Esri World Imagery' }),
  };
  bases['Topográfico'].addTo(mapa);
  L.control.layers(bases, null, { position: 'bottomright' }).addTo(mapa);

  const leyenda = L.control({ position: 'bottomleft' });
  leyenda.onAdd = () => {
    const d = L.DomUtil.create('div', 'map-legend');
    d.appendChild(el('b', { texto: 'Estado' }));
    for (const [c, t] of [['ok', 'Operativo'], ['warn', 'Aviso (batería / cámara)'],
                          ['alarm', 'Alarma de fuego'], ['offline', 'Sin conexión'],
                          ['planned', 'Dado de alta, sin instalar']]) {
      d.appendChild(el('div', {}, [el('i', { clase: 'lg lg-' + c }), t]));
    }
    d.appendChild(el('div', {}, [el('i', { clase: 'lg lg-fire' }), 'Foco estimado']));
    d.appendChild(el('div', {}, [el('i', { clase: 'lg lg-tri' }), 'Foco triangulado']));
    return d;
  };
  leyenda.addTo(mapa);

  capaNodos = L.layerGroup().addTo(mapa);
  capaFuegos = L.layerGroup().addTo(mapa);
  capaTri = L.layerGroup().addTo(mapa);

  // Lista flotante de alertas activas, sobre el mapa. Sustituye a la barra
  // lateral del panel viejo: la vigilancia necesita las alarmas LISTADAS,
  // no solo pintadas — un foco en un mapa alejado es un pixel.
  const caja = el('div', { clase: 'mapa-alertas', id: 'mapa-alertas' });
  caja.hidden = true;
  document.getElementById('mapa-vivo').appendChild(caja);
}

// La lista se reconstruye en cada latido: es texto sin entradas de
// formulario, y las alertas cambian poco. El detalle vive en el panel
// lateral, que ningun refresco destruye.
function pintaListaAlertas(d) {
  const caja = document.getElementById('mapa-alertas');
  if (!caja) return;
  const activas = d.alerts || [];
  if (!activas.length) { caja.hidden = true; vaciar(caja); return; }

  vaciar(caja);
  caja.appendChild(el('h3', {}, [
    el('span', { texto: `Alertas activas (${activas.length})` }),
  ]));
  for (const a of activas.slice(0, 12)) {
    const fila = el('div', { clase: 'mapa-alerta' + (a.simulated ? ' simulada' : '') });
    fila.appendChild(el('b', {
      texto: '🔥 ' + (a.node ? a.node.name : 'nodo ' + a.origin_id) }));
    fila.appendChild(el('span', {
      texto: (a.site_name ? a.site_name + ' · ' : '') +
             (a.max_temp_c != null ? a.max_temp_c.toFixed(1) + ' °C · ' : '') +
             fmtTime(a.last_seen) +
             (a.simulated ? ' · SIMULADA' : '') }));
    fila.addEventListener('click', () => {
      if (a.fire_lat != null) mapa.flyTo([a.fire_lat, a.fire_lon], 15);
      else if (a.node) mapa.flyTo([a.node.lat, a.node.lon], 14);
      detalleAlerta(a);
    });
    caja.appendChild(fila);
  }
  if (activas.length > 12) {
    caja.appendChild(el('div', { clase: 'dim',
      texto: `… y ${activas.length - 12} más` }));
  }
  caja.hidden = false;
}

// ---------------------------------------------------------------------
// Iconos
// ---------------------------------------------------------------------
// Nivel que se PINTA: el del servidor, salvo que el refresco vaya retrasado.
// Se deriva en el cliente (RCR.nivelEfectivo) porque el servidor no manda ese
// estado y la app de campo si lo pintaba: sin esto, el mismo poste sale ambar
// en el movil del vigilante y verde en el panel de la oficina.
const nivelPintado = (n) => RM.nivelEfectivo(n).level;

function iconoNodo(n, atenuado) {
  const forma = n.role === 'router' ? 'node-router'
              : n.role === 'repeater' ? 'node-repeater' : 'node-camera';
  return L.divIcon({
    className: 'node-icon-wrap' + (atenuado ? ' fuera-de-sitio' : ''),
    html: `<div class="node-dot ${forma} st-${esc(nivelPintado(n))}">${esc(n.id)}</div>`,
    iconSize: [30, 30], iconAnchor: [15, 15],
  });
}

const iconoFuego = () => L.divIcon({
  className: 'node-icon-wrap', html: '<div class="fire-dot"></div>',
  iconSize: [24, 24], iconAnchor: [12, 12],
});

const iconoTri = () => L.divIcon({
  className: 'node-icon-wrap', html: '<div class="tri-dot">✛</div>',
  iconSize: [26, 26], iconAnchor: [13, 13],
});

// ---------------------------------------------------------------------
// Panel de detalle de un nodo (sustituye al popup)
// ---------------------------------------------------------------------
function detalleNodo(n) {
  const st = n.status || {};
  const dl = el('dl', { clase: 'datos' });
  const d = (k, v) => {
    dl.appendChild(el('dt', { texto: k }));
    dl.appendChild(typeof v === 'string' ? el('dd', { texto: v }) : el('dd', {}, [v]));
  };
  const efectivo = RM.nivelEfectivo(n);
  d('Estado', LEVEL_NAME[efectivo.level] || efectivo.level);
  // El motivo del retraso se dice aunque el nivel siga siendo otro (un nodo con
  // bateria baja Y refresco retrasado sigue siendo aviso de bateria).
  if (efectivo.motivo) d('Refresco', efectivo.motivo);
  d('Emplazamiento', n.site_name || '—');
  d('Red', n.network);
  d('Papel', ROLE_NAME[n.role] || n.role);
  if (n.profile) d('Perfil', n.profile);
  d('Último contacto', st.last_seen ? fmtTime(st.last_seen) : 'nunca ha emitido');
  d('Batería', st.battery_pct != null ? st.battery_pct + '%' : '—');
  if (st.last_rssi_dbm != null) d('RSSI del enlace', st.last_rssi_dbm + ' dBm');
  if (st.duty_remaining_s != null) {
    d('Presupuesto de emisión', st.duty_remaining_s <= 0
      ? el('span', { clase: 'texto-alarma', texto: '0 s — solo emergencias' })
      : st.duty_remaining_s + ' s');
  }
  const gps = posicionGps(n);
  if (gps) {
    d('Posición GPS', `${gps.valor.lat.toFixed(5)}, ${gps.valor.lon.toFixed(5)}` +
                      (gps.at ? ` · ${fmtTime(gps.at)}` : ''));
  } else if (n.lat != null) {
    d('GPS', `${n.lat.toFixed(5)}, ${n.lon.toFixed(5)} · ${n.alt_m} m ` +
             `(+${n.tower_m} m torre)`);
  }

  const hijos = [dl];
  if (n.maintenance && n.maintenance.length) {
    hijos.push(el('ul', { clase: 'lista' },
      n.maintenance.map((r) => el('li', { texto: r }))));
  }
  if (n.position_source === 'panel') {
    hijos.push(nota('La posición se editó en el panel y el nodo no lo sabe: la próxima ' +
                    'sincronización de la app de campo la revertirá.', 'aviso'));
  }
  if (n.cameras && n.cameras.length) {
    hijos.push(el('h3', { texto: 'Cámaras' }));
    hijos.push(el('ul', { clase: 'lista' }, n.cameras.map((c) => el('li', {
      texto: `${c.label || 'Cam ' + c.camera_id}: az ${c.azimuth_deg}°, ` +
             `tilt ${c.tilt_deg}°` + (c.calib_version ? ` (v${c.calib_version})` : ''),
    }))));
  }

  ctxArmazon.panel(`#${n.id} · ${n.name}`, hijos, [
    { texto: 'Ver ficha completa', clase: 'btn',
      href: `#/nodos/${encodeURIComponent(n.network)}/${n.id}` },
  ]);
}

function detalleAlerta(a) {
  const dl = el('dl', { clase: 'datos' });
  const d = (k, v) => {
    dl.appendChild(el('dt', { texto: k }));
    dl.appendChild(typeof v === 'string' ? el('dd', { texto: v }) : el('dd', {}, [v]));
  };
  d('Tipo', ALARM_TYPE[a.alarm_type] || KIND_NAME[a.kind] || 'Alarma');
  d('Emplazamiento', a.site_name || '—');
  d('Nodo', a.node ? a.node.name : 'nodo ' + a.origin_id);
  if (a.camera_id != null) d('Cámara', String(a.camera_id));
  d('Temp. máxima', a.max_temp_c != null ? a.max_temp_c.toFixed(1) + ' °C' : '—');
  if (a.fire_lat != null) {
    d('Foco estimado', `${a.fire_lat.toFixed(5)}, ${a.fire_lon.toFixed(5)}`);
    d('Distancia y rumbo', `${Math.round(a.fire_dist_m)} m, rumbo ` +
      `${Math.round(a.fire_bearing)}° (±${Math.round(a.fire_unc_m)} m)`);
  } else {
    d('Foco', 'no estimable (horizonte o cámara sin calibrar)');
  }
  d('Recibida', fmtTime(a.last_seen));
  d('Entregas', `${a.deliveries} · router(es) ${(a.gateways || []).join(', ') || '—'}`);

  const hijos = [dl];
  if (a.simulated) hijos.push(nota('Alarma SIMULADA: no avisar a emergencias.', 'info'));
  if (a.optical_axis_only) {
    hijos.push(nota('Sin píxel de la cámara: la posición se estimó con el eje óptico, ' +
                    'así que el foco está en algún punto del cono que ve esa cámara.',
                    'aviso'));
  }

  const acciones = [];
  if (puede(ctxArmazon.estado.sesion.role, 'alerta.acusar') && a.status === 'active') {
    acciones.push({ texto: 'Acusar recibo', clase: 'btn', accion: async (cerrar) => {
      try {
        await pide(`/api/alerts/${a.id}/ack`, { cuerpo: {} });
        aviso('Alerta acusada.');
        cerrar();
        RM.armazon.late();
      } catch (e) { aviso(e.message, 'error'); }
    } });
  }
  ctxArmazon.panel('🔥 Alarma · evento ' + a.event_id, hijos, acciones);
}

// ---------------------------------------------------------------------
// Refresco por diferencias. Lo llama el reloj del armazón.
// ---------------------------------------------------------------------

// Ultima posicion GPS que ha mandado el nodo en un canal POSITION (collar,
// docs/datos-genericos.md §3.7), o null.
function posicionGps(n) {
  const canales = (n.status && n.status.canales) || {};
  let mejor = null;
  for (const c of Object.values(canales)) {
    if (c && c.tipo === 'POSITION' && c.valor && Number.isFinite(c.valor.lat) &&
        (!mejor || String(c.at) > String(mejor.at))) mejor = c;
  }
  return mejor;
}

// Donde se pinta un nodo: un nodo que se mueve, donde dice su ultima trama;
// el resto, donde dice su ficha. null si no hay ni una ni otra.
function posicionNodo(n) {
  const gps = posicionGps(n);
  if (gps) return [gps.valor.lat, gps.valor.lon];
  return n.lat == null || n.lon == null ? null : [n.lat, n.lon];
}

function late(d, estado) {
  if (!mapa) return;
  ctxArmazon = Object.assign(ctxArmazon || {}, { estado, panel: RM.armazon.panel });

  const sitio = estado.sitio ? estado.sitio.slug : null;

  // --- nodos ---
  const vistos = new Set();
  for (const n of d.nodes) {
    const pos = posicionNodo(n);
    if (!pos) continue;   // sin ficha subida ni posicion GPS
    const k = clave(n);
    vistos.add(k);
    // Los nodos de otros emplazamientos se ATENÚAN, no se ocultan: el sitio
    // reencuadra, no recorta.
    const atenuado = !!sitio && n.site !== sitio;
    const previo = marcadorNodo.get(k);
    if (previo) {
      previo.marcador.setLatLng(pos);
      // OJO: se compara el nivel DERIVADO, no n.level. El retraso de refresco
      // aparece por el paso del tiempo, con el mismo payload: comparando
      // n.level el punto se quedaba verde para siempre.
      if (previo.nivel !== nivelPintado(n) || previo.atenuado !== atenuado) {
        previo.marcador.setIcon(iconoNodo(n, atenuado));
        previo.nivel = nivelPintado(n);
        previo.atenuado = atenuado;
      }
      previo.datos = n;
    } else {
      const m = L.marker(pos, { icon: iconoNodo(n, atenuado) }).addTo(capaNodos);
      const entrada = { marcador: m, nivel: nivelPintado(n), atenuado, datos: n };
      m.on('click', () => detalleNodo(entrada.datos));
      marcadorNodo.set(k, entrada);
    }
  }
  for (const [k, v] of marcadorNodo) {
    if (!vistos.has(k)) { capaNodos.removeLayer(v.marcador); marcadorNodo.delete(k); }
  }

  // --- alertas: NUNCA se filtran por sitio ---
  const alertasVistas = new Set();
  for (const a of d.alerts) {
    if (a.fire_lat == null || !a.node) continue;
    alertasVistas.add(a.id);
    const pos = [a.fire_lat, a.fire_lon];
    const previo = capaAlerta.get(a.id);
    if (previo) {
      previo.foco.setLatLng(pos);
      previo.linea.setLatLngs([[a.node.lat, a.node.lon], pos]);
      if (previo.circulo) previo.circulo.setLatLng(pos);
      previo.datos = a;
    } else {
      const linea = L.polyline([[a.node.lat, a.node.lon], pos],
        { color: '#ff5252', weight: 2, dashArray: '6 6' }).addTo(capaFuegos);
      const circulo = a.fire_unc_m ? L.circle(pos, {
        radius: a.fire_unc_m, color: '#ff5252', weight: 1,
        fillColor: '#ff5252', fillOpacity: 0.12 }).addTo(capaFuegos) : null;
      const foco = L.marker(pos, { icon: iconoFuego() }).addTo(capaFuegos);
      const entrada = { foco, linea, circulo, datos: a };
      foco.on('click', () => detalleAlerta(entrada.datos));
      capaAlerta.set(a.id, entrada);
    }
  }
  for (const [id, v] of capaAlerta) {
    if (!alertasVistas.has(id)) {
      capaFuegos.removeLayer(v.foco);
      capaFuegos.removeLayer(v.linea);
      if (v.circulo) capaFuegos.removeLayer(v.circulo);
      capaAlerta.delete(id);
    }
  }

  // --- triangulaciones: se recrean, no llevan interacción con estado ---
  capaTri.clearLayers();
  for (const t of d.triangulations || []) {
    const pos = [t.lat, t.lon];
    if (t.unc_m) {
      L.circle(pos, { radius: t.unc_m, color: '#ffa726', weight: 1, dashArray: '4 4',
                      fillColor: '#ffa726', fillOpacity: 0.1 }).addTo(capaTri);
    }
    const m = L.marker(pos, { icon: iconoTri() }).addTo(capaTri);
    m.on('click', () => {
      ctxArmazon.panel('✛ Foco triangulado', [
        el('dl', { clase: 'datos' }, [
          el('dt', { texto: 'Cruce de nodos' }),
          el('dd', { texto: t.origins.join(' + ') }),
          el('dt', { texto: 'Posición' }),
          el('dd', { texto: `${t.lat.toFixed(5)}, ${t.lon.toFixed(5)} · ±${Math.round(t.unc_m)} m` }),
          el('dt', { texto: 'Ángulo de cruce' }),
          el('dd', { texto: Math.round(t.cross_angle_deg) + '°' }),
        ]),
        nota('El cruce de dos vectores es mucho más preciso que la estimación de un solo ' +
             'nodo, que depende del modelo de terreno plano.', 'info'),
      ], []);
    });
  }

  pintaListaAlertas(d);
  encuadra(d, estado);
}

// Encuadre: al entrar, y al cambiar de emplazamiento. No en cada refresco:
// mover el mapa bajo el ratón de quien está mirando es lo peor que puede
// hacer un panel de vigilancia.
let encuadreDe = undefined;

function encuadra(d, estado) {
  const sitio = estado.sitio ? estado.sitio.slug : null;
  if (encuadrado && encuadreDe === sitio) return;

  const suyos = d.nodes.filter((n) => posicionNodo(n) && (!sitio || n.site === sitio));
  if (suyos.length) {
    mapa.fitBounds(L.latLngBounds(suyos.map(posicionNodo)).pad(0.25));
  } else if (estado.sitio && estado.sitio.map_lat != null) {
    mapa.setView([estado.sitio.map_lat, estado.sitio.map_lon],
                 estado.sitio.map_zoom || 13);
  }
  encuadrado = true;
  encuadreDe = sitio;
}

// ---------------------------------------------------------------------
// Registro en el armazón
// ---------------------------------------------------------------------
RM.armazon.registra({
  id: 'mapa',
  titulo: 'Mapa',
  esMapa: true,
  // El mapa reencuadra por emplazamiento pero no recorta: las alarmas se
  // pintan todas. Por eso no se marca como "todo el cliente" en el rail
  // (reencuadra) ni como filtrada (no filtra alertas).
  ambitoSitio: 'reencuadra',
  muestra(estado) {
    inicia();
    ctxArmazon = { estado, panel: RM.armazon.panel };
    // Un contenedor oculto mide 0×0: sin esto las teselas salen grises o
    // descuadradas al volver al mapa.
    setTimeout(() => mapa.invalidateSize(), 0);
    encuadrado = encuadreDe === (estado.sitio ? estado.sitio.slug : null);
  },
  late,
  monta() { /* el mapa no pinta en #vista */ },
  acciones: {},
});
})();
