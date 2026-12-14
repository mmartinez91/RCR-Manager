'use strict';
// =====================================================================
// Dashboard RCR
// Mapa con los nodos coloreados por estado, alertas activas, posicion
// GPS del nodo que detecta y posicion estimada del foco (con linea
// camara->foco y circulo de incertidumbre). Refresco cada 5 s.
// =====================================================================

// El papel del nodo en la malla ya no es un entero del firmware: es texto, y
// el TIPO de nodo lo dice su perfil de dispositivo (n.profile), que es lo que
// permite que un dia haya nodos solares o de rele sin tocar el panel.
const ROLE_NAME = { sensor: 'Sensor', repeater: 'Repetidor', router: 'Router' };
const ALARM_TYPE = { 1: 'Fuego', 2: 'Temperatura alta', 3: 'Sabotaje', 4: 'Prueba' };
const KIND_NAME = {
  'fire-alarm': 'Fuego', 'high-temp': 'Temperatura alta', 'tamper': 'Sabotaje',
  'test-alarm': 'Prueba', 'low-battery': 'Batería baja',
};
// 'planned' y 'maintenance' NO son averias, y por eso tienen nombre y color
// propios: un poste que todavia no se ha instalado y otro que se ha bajado
// para repararlo se verian los dos en gris junto a uno que se ha caido, y
// eso ensena al operador a ignorar el gris. Que es justo lo que no puede
// pasar en un panel que vigila incendios.
const LEVEL_NAME = {
  ok: 'Operativo', warn: 'Aviso', alarm: 'ALARMA', offline: 'Sin conexión',
  planned: 'Sin instalar', maintenance: 'En mantenimiento',
};

// ---------------------------------------------------------------------
// Sesion
// ---------------------------------------------------------------------
async function checkSession() {
  const res = await fetch('/api/auth/me');
  if (!res.ok) {
    window.location.href = '/login.html';
    return null;
  }
  return res.json();
}

// Selector de cliente. Cambiar de cliente EMITE OTRO TOKEN (POST
// /api/auth/switch): el anterior sigue atado al cliente anterior, y eso es
// lo que se quiere. Se recarga la pagina para no mezclar en el mapa nodos de
// dos clientes durante el refresco.
function montaSelectorCliente(me) {
  const nombre = document.getElementById('tenant-name');
  const sel = document.getElementById('tenant-switch');
  nombre.textContent = me.tenant ? me.tenant.name : '';
  document.getElementById('support-badge').hidden = !me.support;

  const otros = (me.tenants || []).filter((t) => !me.tenant || t.slug !== me.tenant.slug);
  if (!otros.length) return;

  sel.textContent = '';
  const actual = document.createElement('option');
  actual.value = '';
  actual.textContent = 'Cambiar de cliente…';
  sel.appendChild(actual);
  for (const t of me.tenants) {
    const o = document.createElement('option');
    o.value = t.slug;
    o.textContent = `${t.name} (${t.role})`;
    if (me.tenant && t.slug === me.tenant.slug) o.disabled = true;
    sel.appendChild(o);
  }
  sel.hidden = false;
  sel.addEventListener('change', async () => {
    if (!sel.value) return;
    const r = await fetch('/api/auth/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenant: sel.value }),
    });
    if (r.ok) window.location.reload();
    else alert('No se ha podido cambiar de cliente.');
  });
}

document.getElementById('logout-btn').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  window.location.href = '/login.html';
});

// ---------------------------------------------------------------------
// Mapa
// ---------------------------------------------------------------------
const map = L.map('map', { zoomControl: true }).setView([41.425, 2.106], 14);

const baseLayers = {
  'OpenStreetMap': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap',
  }),
  'Topográfico': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17,
    attribution: '&copy; OpenTopoMap (CC-BY-SA)',
  }),
  'Satélite': L.tileLayer(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    { maxZoom: 19, attribution: 'Esri World Imagery' }
  ),
};
baseLayers['Topográfico'].addTo(map);
L.control.layers(baseLayers, null, { position: 'bottomright' }).addTo(map);

// Leyenda
const legend = L.control({ position: 'bottomleft' });
legend.onAdd = () => {
  const div = L.DomUtil.create('div', 'map-legend');
  div.innerHTML =
    '<b>Estado</b>' +
    '<div><i class="lg lg-ok"></i>Operativo</div>' +
    '<div><i class="lg lg-warn"></i>Aviso (batería / cámara)</div>' +
    '<div><i class="lg lg-alarm"></i>Alarma de fuego</div>' +
    '<div><i class="lg lg-offline"></i>Sin conexión</div>' +
    '<div><i class="lg lg-planned"></i>Dado de alta, sin instalar</div>' +
    '<div><i class="lg lg-fire"></i>Foco estimado</div>' +
    '<div><i class="lg lg-tri"></i>Foco triangulado</div>';
  return div;
};
legend.addTo(map);

// Capas que se regeneran en cada refresco
let nodeLayer = L.layerGroup().addTo(map);
let fireLayer = L.layerGroup().addTo(map);
let triLayer = L.layerGroup().addTo(map);
let fittedOnce = false;

// ---------------------------------------------------------------------
// Iconos
// ---------------------------------------------------------------------
function nodeIcon(node) {
  const shape = node.role === 'router' ? 'node-router'
              : node.role === 'repeater' ? 'node-repeater' : 'node-camera';
  return L.divIcon({
    className: 'node-icon-wrap',
    html: `<div class="node-dot ${shape} st-${node.level}" title="">${node.id}</div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
    popupAnchor: [0, -14],
  });
}

function fireIcon() {
  return L.divIcon({
    className: 'node-icon-wrap',
    html: '<div class="fire-dot"></div>',
    iconSize: [24, 24],
    iconAnchor: [12, 12],
    popupAnchor: [0, -12],
  });
}

function triIcon() {
  return L.divIcon({
    className: 'node-icon-wrap',
    html: '<div class="tri-dot">✛</div>',
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    popupAnchor: [0, -13],
  });
}

// ---------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------
function fmtTime(iso) {
  if (!iso) return '—';
  const t = new Date(iso.replace(' ', 'T') + (iso.endsWith('Z') ? '' : 'Z'));
  const s = Math.max(0, (Date.now() - t.getTime()) / 1000);
  if (s < 60) return `hace ${Math.floor(s)} s`;
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${(s / 3600).toFixed(1)} h`;
  return t.toLocaleString('es-ES');
}

// ---------------------------------------------------------------------
// Escapado de TODO lo que viene de la base de datos.
//
// No es paranoia: el nombre de nodo y la etiqueta de camara los escribe la
// app por PUT /api/nodes, y los numericos de estado los escribe el ingest.
// Cualquiera de esos valores acaba aqui dentro de un innerHTML que se
// repinta cada 5 s, asi que un valor con marcado se ejecuta sin un solo clic.
// ---------------------------------------------------------------------
function esc(v) {
  if (v == null) return '';
  return String(v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function nodePopup(n) {
  const st = n.status || {};
  const cams = n.cameras
    .map((c) => `<li>${esc(c.label)}: az ${esc(c.azimuth_deg)}°, tilt ${esc(c.tilt_deg)}°</li>`)
    .join('');
  return `
    <div class="popup">
      <h3>#${esc(n.id)} · ${esc(n.name)}</h3>
      <p><b>${esc(ROLE_NAME[n.role] || n.role)}</b>
         ${n.profile ? `· <span class="dim">${esc(n.profile)}</span>` : ''}
         · <span class="st-text st-text-${esc(n.level)}">${esc(LEVEL_NAME[n.level])}</span></p>
      <p>Red: ${esc(n.network)}</p>
      ${n.lat != null
        ? `<p>GPS: ${n.lat.toFixed(5)}, ${n.lon.toFixed(5)} · ${esc(n.alt_m)} m (+${esc(n.tower_m)} m torre)</p>`
        : '<p>GPS: sin ficha subida</p>'}
      <p>Batería: ${st.battery_pct != null ? esc(st.battery_pct) : '—'}% · Último contacto: ${esc(fmtTime(st.last_seen))}</p>
      ${st.last_rssi_dbm != null ? `<p>RSSI enlace: ${esc(st.last_rssi_dbm)} dBm</p>` : ''}
      ${st.duty_remaining_s != null
        ? `<p>Presupuesto de emisión: ${esc(st.duty_remaining_s)} s${
             st.duty_remaining_s <= 0 ? ' <b>(solo emergencias)</b>' : ''}</p>`
        : ''}
      ${st.access_iface
        ? `<p class="warn-text">⚠ Interfaz de configuración abierta</p>` : ''}
      ${cams ? `<ul class="cam-list">${cams}</ul>` : ''}
    </div>`;
}

function alertPopup(a) {
  return `
    <div class="popup">
      <h3>🔥 Evento #${esc(a.event_id)} · Nodo ${esc(a.origin_id)}</h3>
      <p><b>${esc(ALARM_TYPE[a.alarm_type] || KIND_NAME[a.kind] || 'Alarma')}</b>
         ${a.camera_id != null ? `en cámara ${esc(a.camera_id)}` : ''}
         ${a.simulated ? '<span class="tag-sim">SIMULADA</span>' : ''}</p>
      <p>Temp. máx: ${a.max_temp_c != null ? a.max_temp_c.toFixed(1) + ' °C' : '—'} ·
         píxel (${esc(a.pixel_x)}, ${esc(a.pixel_y)})</p>
      <p>Nodo: ${a.node ? `${a.node.lat.toFixed(5)}, ${a.node.lon.toFixed(5)}` : '—'}</p>
      ${
        a.fire_lat != null
          ? `<p>Foco estimado: ${a.fire_lat.toFixed(5)}, ${a.fire_lon.toFixed(5)}<br>
             a ${Math.round(a.fire_dist_m)} m, rumbo ${Math.round(a.fire_bearing)}° (±${Math.round(a.fire_unc_m)} m)
             ${a.optical_axis_only
               ? '<br><i>sin píxel: estimado con el eje óptico de la cámara</i>' : ''}</p>`
          : '<p>Foco: no estimable (horizonte o cámara sin calibrar)</p>'
      }
      <p>Recibida ${esc(fmtTime(a.last_seen))} · vía router(s) ${esc(a.gateways.join(', ')) || '—'} ·
         ${esc(a.deliveries)} entrega(s)</p>
      <button class="btn-ack" data-alert="${esc(a.id)}">Acusar recibo</button>
    </div>`;
}

// El id es un uuid: se valida la forma antes de meterlo en la URL en lugar
// de pasarlo por Number(), que lo convertiria en NaN.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ackAlert(id) {
  if (!UUID_RE.test(id)) return;
  const r = await fetch(`/api/alerts/${id}/ack`, { method: 'POST' });
  if (r.status === 403) {
    alert('Tu rol no permite acusar recibo de alarmas.');
    return;
  }
  if (r.status === 404) {
    alert('Esa alerta ya no está activa.');
  }
  refresh();
}

// Listener delegado en lugar de onclick= en el HTML. Es lo que permite que la
// Content-Security-Policy no necesite 'unsafe-inline', y sin esa concesion la
// CSP si sirve de algo contra el XSS almacenado.
document.addEventListener('click', (ev) => {
  const b = ev.target.closest ? ev.target.closest('.btn-ack[data-alert]') : null;
  if (b) ackAlert(b.dataset.alert);
});

function render(data) {
  nodeLayer.clearLayers();
  fireLayer.clearLayers();
  triLayer.clearLayers();

  // Nodos. Un nodo puede existir sin ficha subida (lat/lon nulos): se
  // configura en el monte y la app sube la posicion despues, asi que hasta
  // entonces no se puede pintar en el mapa (si en la lista lateral).
  for (const n of data.nodes) {
    if (n.lat == null || n.lon == null) continue;
    L.marker([n.lat, n.lon], { icon: nodeIcon(n) }).addTo(nodeLayer).bindPopup(nodePopup(n));
  }

  // Alertas: foco estimado + linea nodo->foco + circulo de incertidumbre
  for (const a of data.alerts) {
    if (a.fire_lat == null || !a.node) continue;
    const firePos = [a.fire_lat, a.fire_lon];
    L.polyline([[a.node.lat, a.node.lon], firePos], {
      color: '#ff5252', weight: 2, dashArray: '6 6',
    }).addTo(fireLayer);
    if (a.fire_unc_m) {
      L.circle(firePos, {
        radius: a.fire_unc_m, color: '#ff5252', weight: 1,
        fillColor: '#ff5252', fillOpacity: 0.12,
      }).addTo(fireLayer);
    }
    L.marker(firePos, { icon: fireIcon() }).addTo(fireLayer).bindPopup(alertPopup(a));
  }

  // Triangulaciones: cruce de vectores entre alertas de nodos distintos
  for (const t of data.triangulations || []) {
    const pos = [t.lat, t.lon];
    if (t.unc_m) {
      L.circle(pos, {
        radius: t.unc_m, color: '#ffa726', weight: 1, dashArray: '4 4',
        fillColor: '#ffa726', fillOpacity: 0.1,
      }).addTo(triLayer);
    }
    L.marker(pos, { icon: triIcon() }).addTo(triLayer).bindPopup(`
      <div class="popup">
        <h3>✛ Foco triangulado</h3>
        <p>Cruce de las alertas #${t.alerts[0]} y #${t.alerts[1]}
           (nodos ${t.origins.join(' + ')})
           ${t.simulated ? '<span class="tag-sim">SIMULADA</span>' : ''}</p>
        <p>${t.lat.toFixed(5)}, ${t.lon.toFixed(5)} · ±${Math.round(t.unc_m)} m</p>
        <p>Ángulo de cruce: ${Math.round(t.cross_angle_deg)}°</p>
      </div>`);
  }

  // Encuadre inicial
  const situados = data.nodes.filter((n) => n.lat != null && n.lon != null);
  if (!fittedOnce && situados.length) {
    map.fitBounds(L.latLngBounds(situados.map((n) => [n.lat, n.lon])).pad(0.25));
    fittedOnce = true;
  }

  renderSidebar(data);
  document.getElementById('topbar-stats').textContent =
    `${data.counts.online}/${data.counts.total} nodos en línea · ${data.counts.activeAlerts} alerta(s) activa(s)`;
}

function renderSidebar(data) {
  // Mantenimiento preventivo
  const maintPanel = document.getElementById('maintenance-panel');
  const maintUl = document.getElementById('maint-list');
  const maint = data.maintenance || [];
  maintPanel.hidden = maint.length === 0;
  document.getElementById('maint-count').textContent = maint.length;
  maintUl.innerHTML = '';
  for (const m of maint) {
    const li = document.createElement('li');
    li.className = 'item item-warn';
    li.innerHTML =
      `<b>⚠ #${esc(m.id)} ${esc(m.name)}</b>` +
      m.reasons.map((r) => `<span>${esc(r)}</span>`).join('');
    const node = data.nodes.find((n) => n.id === m.id);
    if (node && node.lat != null) {
      li.addEventListener('click', () => map.flyTo([node.lat, node.lon], 15));
    }
    maintUl.appendChild(li);
  }

  // Alertas
  const alertUl = document.getElementById('alert-list');
  document.getElementById('alert-count').textContent = data.alerts.length;
  document.getElementById('alert-count').classList.toggle('badge-alarm', data.alerts.length > 0);
  alertUl.innerHTML = data.alerts.length
    ? ''
    : '<li class="empty">Sin alertas activas</li>';
  for (const a of data.alerts) {
    const li = document.createElement('li');
    li.className = 'item item-alarm';
    li.innerHTML =
      `<b>🔥 ${esc(a.node ? a.node.name : 'Nodo ' + a.origin_id)}</b>` +
      `<span>${a.camera_id != null ? 'Cám ' + esc(a.camera_id) + ' · ' : ''}` +
      `${esc(ALARM_TYPE[a.alarm_type] || KIND_NAME[a.kind] || 'Alarma')}` +
      `${a.simulated ? ' · <i>simulada</i>' : ''}</span>` +
      `<span>${a.max_temp_c != null ? a.max_temp_c.toFixed(1) + ' °C · ' : ''}${esc(fmtTime(a.last_seen))}</span>`;
    li.addEventListener('click', () => {
      if (a.fire_lat != null) {
        map.flyTo([a.fire_lat, a.fire_lon], 16);
      } else if (a.node) {
        map.flyTo([a.node.lat, a.node.lon], 15);
      }
    });
    alertUl.appendChild(li);
  }

  // Nodos
  const nodeUl = document.getElementById('node-list');
  document.getElementById('node-count').textContent =
    `${data.counts.online}/${data.counts.total}`;
  nodeUl.innerHTML = '';
  for (const n of data.nodes) {
    const li = document.createElement('li');
    li.className = 'item';
    li.innerHTML =
      `<span class="dot st-${esc(n.level)}"></span>` +
      `<b>#${esc(n.id)} ${esc(n.name)}</b>` +
      `<span class="item-sub">${esc(ROLE_NAME[n.role] || n.role)} · ${esc(LEVEL_NAME[n.level])}` +
      `${n.status && n.status.battery_pct != null ? ' · ' + esc(n.status.battery_pct) + '%' : ''}` +
      `${n.lat == null ? ' · <i>sin ficha</i>' : ''}</span>`;
    if (n.lat != null) li.addEventListener('click', () => map.flyTo([n.lat, n.lon], 15));
    nodeUl.appendChild(li);
  }
}

// ---------------------------------------------------------------------
// Ciclo de refresco
// ---------------------------------------------------------------------
async function refresh() {
  try {
    const res = await fetch('/api/overview');
    if (res.status === 401) {
      window.location.href = '/login.html';
      return;
    }
    render(await res.json());
  } catch (err) {
    console.warn('error de refresco', err);
  }
}

(async () => {
  const me = await checkSession();
  if (!me) return;
  document.getElementById('user-name').textContent = `${me.email} · ${me.role}`;
  montaSelectorCliente(me);
  refresh();
  setInterval(refresh, 5000);
})();
