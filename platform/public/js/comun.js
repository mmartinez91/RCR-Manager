'use strict';
// =====================================================================
// Utilidades compartidas por el mapa (dashboard.js) y la gestion
// (gestion.js). Script PLANO, no modulo ES: convertir dashboard.js en
// modulo para poder importar significaria tocar el fichero que vigila
// incendios a cambio de sintaxis, y no compensa.
//
// Todo cuelga de window.RCR.
// =====================================================================
(function () {
  // -------------------------------------------------------------------
  // Escapado de TODO lo que viene de la base de datos.
  //
  // No es paranoia: el nombre de un nodo y la etiqueta de una camara los
  // escribe la app de campo por PUT /api/nodes, y los numericos de estado
  // los escribe la ingesta. Cualquiera de esos valores acaba dentro de un
  // innerHTML, asi que un valor con marcado se ejecutaria sin un solo clic.
  //
  // Vive aqui y no copiado en dos ficheros: el dia que haya que arreglar el
  // escapado, se arregla una vez.
  // -------------------------------------------------------------------
  function esc(v) {
    if (v == null) return '';
    return String(v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Tiempo relativo. Acepta lo que devuelve Postgres (ISO con zona) y lo que
  // escribia la version SQLite ('YYYY-MM-DD HH:MM:SS' en UTC, sin zona).
  function fmtTime(iso) {
    if (!iso) return '—';
    const s = String(iso);
    const t = new Date(/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
    if (isNaN(t.getTime())) return '—';
    const seg = Math.max(0, (Date.now() - t.getTime()) / 1000);
    if (seg < 60) return `hace ${Math.floor(seg)} s`;
    if (seg < 3600) return `hace ${Math.floor(seg / 60)} min`;
    if (seg < 86400) return `hace ${(seg / 3600).toFixed(1)} h`;
    if (seg < 86400 * 30) return `hace ${Math.floor(seg / 86400)} d`;
    return t.toLocaleDateString('es-ES');
  }

  function fmtFecha(iso) {
    if (!iso) return '—';
    const t = new Date(iso);
    return isNaN(t.getTime()) ? '—' : t.toLocaleString('es-ES');
  }

  // -------------------------------------------------------------------
  // Llamadas al API. El 401 lleva al login desde UN solo sitio: repartido
  // por cada fetch, basta olvidarse en uno para que la sesion caducada se
  // vea como una pantalla vacia sin explicacion.
  // -------------------------------------------------------------------
  async function pide(url, opciones) {
    const o = Object.assign({ headers: {} }, opciones || {});
    if (o.cuerpo !== undefined) {
      o.method = o.method || 'POST';
      o.headers['Content-Type'] = 'application/json';
      o.body = JSON.stringify(o.cuerpo);
      delete o.cuerpo;
    }
    const res = await fetch(url, o);
    if (res.status === 401) {
      window.location.href = '/login.html';
      throw new Error('sesion caducada');
    }
    let cuerpo = null;
    try { cuerpo = await res.json(); } catch { /* sin cuerpo */ }
    if (!res.ok) {
      const e = new Error((cuerpo && cuerpo.error) || `error ${res.status}`);
      e.status = res.status;
      e.cuerpo = cuerpo;
      throw e;
    }
    return cuerpo;
  }

  // -------------------------------------------------------------------
  // Permisos.
  //
  // Calcado de los middlewares del servidor (server/gestion.js). NO es la
  // seguridad —esa esta en el servidor y no se puede quitar desde aqui— es
  // para no pintar botones que van a devolver 403: un usuario al que se le
  // ensena un boton que no puede usar acaba pidiendo que le suban el rol
  // por algo a lo que el panel le invito.
  //
  // Si aqui y alla dejan de coincidir, lo que pasa es que sobra o falta un
  // boton, nunca que se abra un permiso.
  // -------------------------------------------------------------------
  const JERARQUIA = { owner: 5, admin: 4, operator: 3, installer: 2, viewer: 1 };

  const MINIMO = {
    'inicio.ver': 'viewer',
    'avisos.ver': 'viewer',
    'avisos.gestionar': 'admin',
    'usuarios.ver': 'admin',
    // El historial de alarmas es lectura: la trazabilidad de un evento (quien
    // lo acuso y si el aviso salio) tiene que poder ensenarse a quien vigila,
    // no solo a quien administra.
    'alertas.ver': 'viewer',
    // Cualquiera puede cambiar SU contrasena: la invitacion entrega una de un
    // solo uso y sin esto no habia forma de dejar de usarla desde el panel.
    'cuenta.ver': 'viewer',
    // Custodia de la clave de malla. Refleja el servidor, que exige admin en
    // las cuatro rutas de /networks/:slug/escrow.
    'escrow.ver': 'admin',
    'escrow.gestionar': 'admin',
    'sitio.crear': 'admin',
    'sitio.editar': 'admin',
    'sitio.borrar': 'admin',
    'red.crear': 'admin',
    'red.editar': 'admin',
    'red.archivar': 'admin',
    'nodo.crear': 'installer',
    'nodo.editar': 'installer',
    'nodo.camaras': 'installer',
    'nodo.reposicionar': 'operator',
    'nodo.estado': 'operator',
    'nodo.retirar': 'operator',
    'nodo.borrar': 'admin',
    'credencial.ver': 'admin',
    'credencial.emitir': 'admin',
    'credencial.revocar': 'admin',
    'provision.generar': 'admin',
    'plantilla.crear': 'admin',
    'plantilla.aplicar': 'admin',
    'alerta.acusar': 'operator',
    'auditoria.ver': 'admin',
    'consumo.ver': 'admin',
  };

  function puede(rol, accion) {
    const min = MINIMO[accion];
    if (!min) return false;
    return (JERARQUIA[rol] || 0) >= JERARQUIA[min];
  }

  // -------------------------------------------------------------------
  // Construccion de nodos del DOM.
  //
  // La Content-Security-Policy no lleva 'unsafe-inline' en script-src a
  // proposito, asi que nada de onclick= en el marcado. Y el texto va por
  // textContent, no por innerHTML: es escapado por construccion, sin
  // depender de que nadie se acuerde de llamar a esc().
  // -------------------------------------------------------------------
  function el(tag, props, hijos) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'texto') n.textContent = v;
      else if (k === 'clase') n.className = v;
      else if (k === 'html') n.innerHTML = v;      // solo para marcado propio
      else if (k.startsWith('data')) n.setAttribute(k.replace(/([A-Z])/g, '-$1').toLowerCase(), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const h of [].concat(hijos || [])) {
      if (h === null || h === undefined || h === false) continue;
      n.appendChild(typeof h === 'string' ? document.createTextNode(h) : h);
    }
    return n;
  }

  function vaciar(nodo) {
    while (nodo.firstChild) nodo.removeChild(nodo.firstChild);
    return nodo;
  }


  // -------------------------------------------------------------------
  // Piezas de interfaz compartidas.
  //
  // Vivían dentro de gestion.js, que era a la vez armazón, utilidades y seis
  // vistas en 1.400 líneas. Al partir el panel en un armazón único con
  // secciones, el mapa necesita las mismas piezas (tablas, notas, avisos,
  // diálogos) que la gestión, y tener dos copias de un escapado o de un
  // diálogo bloqueante es cómo se acaba arreglando sólo una.
  // -------------------------------------------------------------------
// ---------------------------------------------------------------------
// Avisos y diálogos
// ---------------------------------------------------------------------
let avisoTimer = null;

function aviso(texto, tipo) {
  const caja = cajaAviso();
  caja.textContent = texto;
  caja.className = 'aviso-flotante aviso-' + (tipo || 'ok');
  caja.hidden = false;
  clearTimeout(avisoTimer);
  // Los errores se quedan más tiempo: son los que hay que leer enteros.
  avisoTimer = setTimeout(() => { caja.hidden = true; },
                          tipo === 'error' ? 12000 : 5000);
}

// El aviso y el diálogo se crean al vuelo si el armazón no los trajo, para
// que cualquier página que cargue comun.js pueda usarlos sin repetir marcado.
function contenedor(id, clase, padre) {
  let n = document.getElementById(id);
  if (!n) {
    n = el('div', { id, clase });
    n.hidden = true;
    (padre || document.body).appendChild(n);
  }
  return n;
}

function cajaAviso() { return contenedor('aviso', 'aviso-flotante'); }

function cajaModal() {
  const fondo = contenedor('modal-fondo', 'modal-fondo');
  let m = document.getElementById('modal');
  if (!m) {
    m = el('div', { id: 'modal', clase: 'modal', role: 'dialog', 'aria-modal': 'true' });
    fondo.appendChild(m);
    // Pulsar fuera cierra, salvo que el diálogo sea obligatorio: el del token
    // de ingesta se enseña UNA vez y cerrarlo por error obliga a revocar.
    fondo.addEventListener('click', (ev) => {
      if (ev.target !== fondo) return;
      if (fondo.dataset.obligatorio) return;
      cerrarModal();
    });
  }
  return { fondo, m };
}

function cerrarModal() {
  const { fondo, m } = cajaModal();
  fondo.hidden = true;
  vaciar(m);
}

// Diálogo bloqueante: no se cierra pulsando fuera ni con Escape cuando
// `obligatorio` está puesto. Se usa para el token de ingesta, que si se
// pierde obliga a revocar y emitir otro.
function modal(titulo, contenido, botones, obligatorio) {
  const { fondo, m: caja } = cajaModal();
  const m = vaciar(caja);
  m.appendChild(el('h2', { texto: titulo }));
  for (const c of [].concat(contenido)) m.appendChild(c);
  const pie = el('div', { clase: 'modal-pie' });
  for (const b of botones || []) {
    const btn = el('button', { clase: b.clase || 'btn', texto: b.texto });
    btn.addEventListener('click', () => b.accion(cerrarModal));
    pie.appendChild(btn);
  }
  m.appendChild(pie);
  fondo.hidden = false;
  fondo.dataset.obligatorio = obligatorio ? '1' : '';
}

// ---------------------------------------------------------------------
// Formularios: se construyen a partir de una descripción, para que todas
// las pantallas validen y se vean igual.
// ---------------------------------------------------------------------
function campo(def) {
  const id = 'c-' + def.nombre;
  const envoltura = el('div', { clase: 'campo' + (def.ancho ? ' campo-' + def.ancho : '') });
  envoltura.appendChild(el('label', { for: id, texto: def.etiqueta }));

  let control;
  if (def.tipo === 'select') {
    control = el('select', { id, name: def.nombre });
    for (const o of def.opciones) {
      const op = el('option', { value: o.valor, texto: o.texto });
      if (o.valor === def.valor) op.selected = true;
      control.appendChild(op);
    }
  } else if (def.tipo === 'textarea') {
    control = el('textarea', { id, name: def.nombre, rows: def.filas || 3 });
    control.value = def.valor == null ? '' : def.valor;
  } else {
    control = el('input', {
      id, name: def.nombre, type: def.tipo || 'text',
      placeholder: def.pista || '', step: def.paso || null,
      min: def.min != null ? def.min : null, max: def.max != null ? def.max : null,
    });
    control.value = def.valor == null ? '' : def.valor;
  }
  envoltura.appendChild(control);
  if (def.ayuda) envoltura.appendChild(el('small', { clase: 'ayuda', texto: def.ayuda }));
  return envoltura;
}

function valores(form) {
  const out = {};
  for (const c of form.querySelectorAll('input, select, textarea')) {
    out[c.name] = c.value.trim();
  }
  return out;
}

function numero(v) {
  if (v === '' || v === null || v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

// ---------------------------------------------------------------------
// Piezas reutilizables
// ---------------------------------------------------------------------
function tabla(cabeceras, filas) {
  const t = el('table', { clase: 'tabla' });
  const thead = el('thead');
  const tr = el('tr');
  for (const c of cabeceras) tr.appendChild(el('th', { texto: c }));
  thead.appendChild(tr);
  t.appendChild(thead);
  const tbody = el('tbody');
  for (const f of filas) tbody.appendChild(f);
  t.appendChild(tbody);
  // El desplazamiento pertenece a cada tabla, no a toda la vista. En una
  // pantalla estrecha, dejar que la tabla ensanche #vista coloca la barra
  // horizontal al final de formularios muy largos y vuelve inaccesibles las
  // columnas de la derecha.
  return el('div', {
    clase: 'tabla-scroll', tabindex: '0', role: 'region',
    'aria-label': 'Tabla desplazable horizontalmente',
  }, [t]);
}

function etiqueta(texto, clase) {
  return el('span', { clase: 'chip chip-' + clase, texto });
}

// -------------------------------------------------------------------
// Etiquetas de dominio, compartidas por el mapa y la gestion: los valores
// de la base salen en el idioma del esquema y la pantalla es para quien
// esta de guardia, no para quien escribio el DDL. Viven aqui para que una
// correccion de texto no haya que hacerla en dos ficheros.
//
// El ciclo de vida no es la salud: un nodo planificado no esta averiado,
// todavia no se ha instalado, y pintarlo igual que uno caido enseña al
// operador a ignorar el color.
// -------------------------------------------------------------------
const CICLO = {
  planned: { texto: 'planificado', clase: 'plan' },
  active: { texto: 'activo', clase: 'ok' },
  maintenance: { texto: 'mantenimiento', clase: 'warn' },
  retired: { texto: 'retirado', clase: 'dim' },
};

const ROL_NODO = { sensor: 'Sensor', repeater: 'Repetidor', router: 'Router' };

// Los valores de la base salen en el idioma del esquema; la pantalla es para
// quien esta de guardia, no para quien escribio el DDL.
const ESTADO_EVENTO = { active: 'activa', acknowledged: 'acusada', cleared: 'rearmada' };
const TIPO_EVENTO = {
  'fire-alarm': 'Fuego', 'high-temp': 'Temperatura alta', 'tamper': 'Sabotaje',
  'test-alarm': 'Prueba', 'low-battery': 'Bateria baja',
  'umbral-canal': 'Umbral de canal',
};
const TIPO_ALARMA_NUM = { 1: 'Fuego', 2: 'Temperatura alta', 3: 'Sabotaje', 4: 'Prueba' };
const NIVEL_SALUD = {
  ok: 'Operativo', warn: 'Aviso', alarm: 'ALARMA', offline: 'Sin conexión',
  planned: 'Sin instalar', maintenance: 'En mantenimiento',
  // Falta UN refresco, no los tres latidos que declaran la caída.
  delayed: 'Refresco retrasado',
};

// Duración legible corta: por debajo de dos minutos, segundos.
function fmtDuracion(ms) {
  return ms >= 120000 ? `${Math.round(ms / 60000)} min` : `${Math.round(ms / 1000)} s`;
}

// Primer nivel de degradación del contacto, DERIVADO en el cliente.
//
// /api/overview ya manda status.refresh_after_ms por nodo, pero el servidor no
// lo convierte en nivel: lo derivaba únicamente la app de campo
// (android .../ui/MapScreen.kt:142). O sea que del MISMO nodo la app decía
// «refresco retrasado» y el panel decía «operativo». Se deriva aquí con la
// misma regla y el mismo campo, en vez de añadir un valor nuevo a `level` en
// el servidor: la app consume ese contrato por nombre y un valor nuevo le
// llegaría sin traducción a su pantalla de lista (PlatformScreen.kt:251).
//
// No pisa un nivel que ya tiene motivo propio. Un nodo con la batería al 8 % y
// el refresco retrasado sigue siendo un aviso de batería: el retraso se añade
// como MOTIVO y no tapa el dato que importa.
function nivelEfectivo(n) {
  const st = (n && n.status) || {};
  const ventana = Number(st.refresh_after_ms) || 0;
  const visto = st.last_seen ? new Date(st.last_seen).getTime() : 0;
  if (!ventana || !visto) return { level: n.level, motivo: null };
  const edad = Date.now() - visto;
  if (edad <= ventana) return { level: n.level, motivo: null };
  return {
    level: n.level === 'ok' ? 'delayed' : n.level,
    motivo: `sin refrescar desde hace ${fmtDuracion(edad)} ` +
            `(se espera cada ${fmtDuracion(ventana)})`,
  };
}

function bloque(titulo, hijos, clase) {
  const s = el('section', { clase: 'bloque ' + (clase || '') });
  if (titulo) s.appendChild(el('h2', { texto: titulo }));
  for (const h of [].concat(hijos || [])) if (h) s.appendChild(h);
  return s;
}

function nota(texto, tipo) {
  return el('p', { clase: 'nota nota-' + (tipo || 'info'), texto });
}

  window.RCR = { esc, fmtTime, fmtFecha, UUID_RE, pide, puede, JERARQUIA, MINIMO,
                 el, vaciar,
                 aviso, modal, cerrarModal, campo, valores, numero,
                 tabla, etiqueta, bloque, nota,
                 CICLO, ROL_NODO, ESTADO_EVENTO, TIPO_EVENTO, TIPO_ALARMA_NUM,
                 NIVEL_SALUD, nivelEfectivo, fmtDuracion };
})();
