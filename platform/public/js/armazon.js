'use strict';
// Envuelto en un IIFE: estos ficheros son scripts PLANOS y comparten el
// ambito global. Sin el cierre, los `const` destructurados de window.RCR
// (el, pide, esc...) colisionan entre ficheros y el segundo script muere
// con "Identifier has already been declared" antes de ejecutar nada.
(() => {

// =====================================================================
// Armazón del panel: una sola página con selector de cliente, selector de
// EMPLAZAMIENTO, rail de navegación y secciones registradas.
//
// TRES REGLAS QUE ESTE FICHERO EXISTE PARA SOSTENER
//
//  1. EL ÁMBITO DE SITIO NO FILTRA LAS ALARMAS.
//     En UniFi elegir un sitio oculta todo lo demás. Aquí eso significaría
//     que un operador con el foco puesto en Collserola no ve el fuego que
//     acaba de declarar un poste de Montseny. Así que el sitio filtra
//     INVENTARIO —tablas de dispositivos, redes, credenciales, ajustes— y
//     reencuadra el mapa; nunca las alertas activas, ni el contador de la
//     cabecera, ni la capa de alarmas. Una alarma de fuera del sitio activo
//     se enseña igual, con el nombre de su emplazamiento al lado.
//     Es la desviación deliberada del modelo que imitamos, y es la que
//     evita el fallo más caro de todo el rediseño: uno silencioso, en el
//     que nada da error y simplemente falta un fuego en la lista.
//
//  2. UN SOLO RELOJ, Y NO ESCRIBE EN EL CONTENIDO.
//     El reloj de vigilancia (5 s) es del armazón y corre siempre, sea cual
//     sea la sección visible. Escribe en exactamente tres sitios: el
//     contador de alarmas de la cabecera, las capas del mapa y la banda de
//     alarma. NUNCA dentro de la sección: un formulario a medio escribir se
//     vaciaría, y el diálogo del token de ingesta —que se enseña una vez—
//     se cerraría solo antes de que nadie lo copie.
//
//  3. UNA SOLA INSTANCIA DE LEAFLET, VIVA TODA LA SESIÓN.
//     El contenedor del mapa es hermano del de las secciones y se muestra u
//     oculta; no se saca del DOM. Volver a llamar a L.map sobre el mismo
//     elemento lanza «Map container is already initialized», y un
//     contenedor oculto mide 0×0, así que al mostrarlo hay que llamar a
//     invalidateSize() o las teselas salen grises.
// =====================================================================

const R = window.RCR;
const { el, vaciar, pide, puede, aviso, nota, bloque } = R;

// ---------------------------------------------------------------------
// Estado del armazón
// ---------------------------------------------------------------------
const estado = {
  sesion: null,       // {email, role, tenant, tenants, staff, support}
  cartera: [],        // clientes accesibles, cada uno con sus sitios y resumen
  sitios: [],         // emplazamientos del cliente
  sitio: null,        // el activo, o null = todos
  vista: null,        // id de la sección visible
  params: null,       // URLSearchParams de la ruta
  ruta: [],           // trozos del hash
  ultimoOverview: null,
  carteraVista: { consulta: '', cliente: '', estado: 'todos', modo: 'rejilla' },
};

const secciones = new Map();

// Registro de secciones. Cada fichero de vistas llama a esto; el armazón no
// sabe nada de ellas más que su contrato.
//
//   id          va en el hash: #/<id>
//   titulo      texto del rail
//   necesita    permiso mínimo para que aparezca en el rail (o null)
//   ambitoSitio true  = el selector de sitio la filtra
//               false = es del cliente entero (alertas, auditoría, consumo)
//   monta(caja, ctx)  pinta la sección. ctx = {estado, sitio, params, ruta}
//   acciones    { 'nombre-accion': async (boton, ctx) => {} }
//   esMapa      la trata como la sección del mapa (contenedor propio)
function registra(def) {
  secciones.set(def.id, def);
}

// La primera vista es el equivalente al Site Manager de UniFi: no mezcla
// datos de clientes, solo presenta los contextos a los que la identidad ya
// tiene acceso y permite entrar en uno. Las consultas siguen separadas por
// RLS en el servidor.
registra({
  id: 'cartera', titulo: 'Cartera', ambitoTenant: false, ambitoSitio: false,
  monta: montaCartera,
  submenu: [
    { titulo: 'Vista de tarjetas', hash: '#/cartera?modo=rejilla' },
    { titulo: 'Vista de lista', hash: '#/cartera?modo=lista' },
    { titulo: 'Con alarmas', hash: '#/cartera?estado=alarmas' },
    { titulo: 'Sin dispositivos', hash: '#/cartera?estado=vacios' },
  ],
  acciones: {
    'crear-sitio': async () => navega('#/redes'),
  },
});

// ---------------------------------------------------------------------
// Navegación
// ---------------------------------------------------------------------
function navega(hash) {
  if (window.location.hash === hash) ruta();
  else window.location.hash = hash;
}

// Recarga la sección visible. Es lo que llaman las vistas después de una
// escritura correcta: el contenido no se repinta solo por un reloj.
function recarga() {
  return ruta();
}

// El sitio activo va en la URL, no en la sesión: así un enlace a
// «#/dispositivos?site=montseny» abre lo que dice, y dos pestañas pueden
// mirar dos emplazamientos a la vez. Meterlo en el JWT obligaría a emitir
// otro token por cada cambio de sitio, que es una vuelta al servidor para
// cambiar de pestaña.
function conSitio(hash) {
  if (!estado.sitio) return hash;
  const [camino, consulta] = hash.replace(/^#/, '').split('?');
  const p = new URLSearchParams(consulta || '');
  p.set('site', estado.sitio.slug);
  return '#' + camino + '?' + p.toString();
}

// Sufijo para las llamadas al API de las secciones con ámbito de sitio.
function qSitio(extra) {
  const p = new URLSearchParams(extra || '');
  if (estado.sitio) p.set('site', estado.sitio.slug);
  const s = p.toString();
  return s ? '?' + s : '';
}

// ---------------------------------------------------------------------
// Rail
// ---------------------------------------------------------------------
function pintaRail() {
  const rail = vaciar(document.getElementById('rail'));
  const iconos = {
    inicio: '<path d="M3 11 12 3l9 8"/><path d="M5 10v10h14V10M9 20v-6h6v6"/>',
    cartera: '<rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><rect x="14" y="14" width="6" height="6"/>',
    mapa: '<path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3z"/><path d="M9 3v15M15 6v15"/>',
    nodos: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/><path d="M12 1v3M12 20v3M1 12h3M20 12h3"/>',
    redes: '<circle cx="5" cy="12" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="19" cy="19" r="2"/><path d="m7 11 10-5M7 13l10 5"/>',
    plantillas: '<path d="M5 3h11l3 3v15H5z"/><path d="M16 3v4h4M8 11h8M8 15h8"/>',
    credenciales: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9M18 12v3M15 12v2"/>',
    provision: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 20h16"/>',
    auditoria: '<path d="M6 3h12v18H6z"/><path d="M9 8h6M9 12h6M9 16h4"/>',
    consumo: '<path d="M4 19a8 8 0 1 1 16 0"/><path d="m12 15 4-5"/><circle cx="12" cy="19" r="1"/>',
    avisos: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/>',
    usuarios: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-5 3-8 7-8s7 3 7 8M17 11h5M19.5 8.5v5"/>',
    proveedor: '<path d="M4 20h16M6 20V9h12v11M9 9V5h6v4M9 13h2M13 13h2M9 16h2M13 16h2"/>',
  };
  for (const s of secciones.values()) {
    if (s.soloStaff && !estado.sesion.staff) continue;
    if (s.necesita && !puede(estado.sesion.role, s.necesita)) continue;
    const a = el('a', {
      href: s.ambitoTenant === false ? '#/' + s.id : conSitio('#/' + s.id),
      clase: estado.vista === s.id ? 'activo' : '',
      dataVista: s.id,
      title: s.titulo,
    }, [
      el('span', { clase: 'rail-icono', html:
        `<svg viewBox="0 0 24 24" aria-hidden="true">${iconos[s.id] || '<circle cx="12" cy="12" r="3"/>'}</svg>` }),
      el('span', { clase: 'rail-etiqueta', texto: s.titulo }),
    ]);
    if (s.ambitoTenant === false) {
      a.appendChild(el('span', { clase: 'rail-todo', texto: 'todos los clientes' }));
    } else if (s.ambitoSitio === false) {
      // Se marca lo que NO se filtra por sitio: si no, el operador cree que
      // está viendo sólo su emplazamiento y no es verdad.
      a.appendChild(el('span', { clase: 'rail-todo', texto: 'todo el cliente' }));
    }

    // Submenu flotante (solo donde la seccion define destinos reales, o sea
    // enlaces profundos con parametros que la vista sabe leer). El CSS lo
    // muestra al pasar el raton en escritorio; en movil no aparece.
    if (Array.isArray(s.submenu) && s.submenu.length) {
      const sub = el('div', { clase: 'rail-sub', role: 'menu' }, [
        el('div', { clase: 'rail-sub-titulo', texto: s.titulo }),
        ...s.submenu.map((it) => el('a', {
          href: s.ambitoSitio === false ? it.hash : conSitio(it.hash),
          texto: it.titulo,
          role: 'menuitem',
        })),
      ]);
      rail.appendChild(el('div', { clase: 'rail-item' }, [a, sub]));
    } else {
      rail.appendChild(a);
    }
  }
}

// ---------------------------------------------------------------------
// Selectores de cabecera
// ---------------------------------------------------------------------
function pintaSelectorCliente() {
  const nombre = document.getElementById('tenant-name');
  nombre.textContent = estado.sesion.tenant.name;
  document.getElementById('support-badge').hidden = !estado.sesion.support;
}

function pintaSelectorSitio() {
  document.getElementById('site-name').textContent =
    estado.sitio ? estado.sitio.name : 'Todos los emplazamientos';
}

function rolLegible(rol) {
  return ({ owner: 'Propietario', admin: 'Administrador', operator: 'Operador',
            installer: 'Instalador', viewer: 'Solo lectura', support: 'Soporte' })[rol] || rol;
}

function resumenCliente(c) {
  const n = c.counts || {};
  return `${n.sites || 0} emplaz. · ${n.nodes || 0} nodos · ${n.networks || 0} redes`;
}

function coincideContexto(c, filtro) {
  if (!filtro) return true;
  const q = filtro.toLocaleLowerCase('es');
  return c.name.toLocaleLowerCase('es').includes(q) || c.slug.includes(q) ||
    (c.sites || []).some((s) => s.name.toLocaleLowerCase('es').includes(q) || s.slug.includes(q));
}

function tarjetaCliente(c, amplia = false) {
  const actual = c.slug === estado.sesion.tenant.slug;
  const disponible = c.status === 'active';
  const cabecera = el('button', {
    clase: 'contexto-cliente-cabecera', type: 'button',
    dataAccion: disponible ? 'cambiar-contexto' : null,
    dataCliente: disponible ? c.slug : null, dataSitio: '',
    title: disponible ? `Abrir ${c.name}` : 'Cliente suspendido',
  }, [
    el('span', { clase: 'contexto-avatar', texto: c.name.slice(0, 2).toUpperCase() }),
    el('span', { clase: 'contexto-cliente-texto' }, [
      el('span', { clase: 'contexto-cliente-nombre', texto: c.name }),
      el('span', { clase: 'contexto-cliente-meta', texto: resumenCliente(c) }),
    ]),
    actual ? el('span', { clase: 'contexto-actual', texto: 'ACTUAL' }) : null,
    !disponible ? el('span', { clase: 'contexto-suspendido', texto: 'SUSPENDIDO' }) : null,
    el('span', { clase: 'contexto-rol', texto: rolLegible(c.role) }),
  ]);

  const sitios = el('div', { clase: 'contexto-sitios' });
  sitios.appendChild(el('button', {
    clase: 'contexto-sitio ' + (actual && !estado.sitio ? 'seleccionado' : ''),
    type: 'button', dataAccion: disponible ? 'cambiar-contexto' : null,
    dataCliente: disponible ? c.slug : null, dataSitio: '',
  }, [
    el('span', { clase: 'contexto-sitio-icono', texto: '◎' }),
    el('span', { texto: 'Todos los emplazamientos' }),
    (c.counts && c.counts.activeAlerts) ? el('span', {
      clase: 'contexto-alertas', texto: String(c.counts.activeAlerts),
      title: 'Alertas activas',
    }) : null,
  ]));
  for (const s of c.sites || []) {
    sitios.appendChild(el('button', {
      clase: 'contexto-sitio ' +
        (actual && estado.sitio && estado.sitio.slug === s.slug ? 'seleccionado' : ''),
      type: 'button', dataAccion: disponible ? 'cambiar-contexto' : null,
      dataCliente: disponible ? c.slug : null, dataSitio: s.slug,
    }, [
      el('span', { clase: 'contexto-sitio-icono', texto: '⌖' }),
      el('span', { clase: 'contexto-sitio-texto' }, [
        el('span', { texto: s.name }),
        el('small', { texto: `${s.nodes || 0} nodos · ${s.networks || 0} redes` }),
      ]),
      s.active_alerts ? el('span', {
        clase: 'contexto-alertas', texto: String(s.active_alerts), title: 'Alertas activas',
      }) : null,
    ]));
  }
  if (!(c.sites || []).length) {
    sitios.appendChild(el('p', { clase: 'contexto-vacio', texto: 'Sin emplazamientos' }));
  }

  return el('article', {
    clase: `contexto-cliente${actual ? ' actual' : ''}${amplia ? ' amplia' : ''}`,
  }, [cabecera, sitios]);
}

function pintaContextoLista(filtro = '') {
  const lista = vaciar(document.getElementById('contexto-lista'));
  const visibles = estado.cartera.filter((c) => coincideContexto(c, filtro));
  for (const c of visibles) lista.appendChild(tarjetaCliente(c));
  if (!visibles.length) {
    lista.appendChild(el('div', { clase: 'contexto-sin-resultados' }, [
      el('strong', { texto: 'No hay coincidencias' }),
      el('span', { texto: 'Prueba con el nombre del cliente, del sitio o su slug.' }),
    ]));
  }
}

function abreContexto() {
  pintaContextoLista(document.getElementById('contexto-filtro').value.trim());
  document.getElementById('contexto-fondo').hidden = false;
  document.getElementById('context-switch').setAttribute('aria-expanded', 'true');
  document.getElementById('contexto-filtro').focus();
}

function cierraContexto() {
  document.getElementById('contexto-fondo').hidden = true;
  document.getElementById('context-switch').setAttribute('aria-expanded', 'false');
}

function hashContexto(sitio) {
  const vista = estado.vista === 'cartera' ? 'mapa' : (estado.vista || 'mapa');
  const p = new URLSearchParams(estado.params || '');
  if (sitio) p.set('site', sitio); else p.delete('site');
  const q = p.toString();
  return '#/' + vista + (q ? '?' + q : '');
}

async function cambiaContexto(cliente, sitio) {
  cierraContexto();
  if (cliente === estado.sesion.tenant.slug) {
    window.location.hash = hashContexto(sitio);
    return;
  }
  await pide('/api/auth/switch', { cuerpo: { tenant: cliente } });
  // La cookie ya pertenece al cliente nuevo. replaceState fija la ruta de
  // destino y reload fuerza a reconstruir TODO el estado del armazon.
  history.replaceState(null, '', '/' + hashContexto(sitio));
  window.location.reload();
}

async function montaCartera(caja, ctx) {
  const vista = estado.carteraVista;
  // Enlaces profundos del submenu del rail: #/cartera?modo=lista etc.
  if (ctx && ctx.params) {
    const m = ctx.params.get('modo');
    if (m === 'rejilla' || m === 'lista') vista.modo = m;
    const e = ctx.params.get('estado');
    if (['todos', 'alarmas', 'inventario', 'vacios', 'operational',
         'commissioning', 'maintenance', 'planned'].includes(e)) vista.estado = e;
  }
  const selectorCliente = el('select', { id: 'sm-cliente', 'aria-label': 'Filtrar por cliente' }, [
    el('option', { value: '', texto: `Todos los clientes (${estado.cartera.length})` }),
    ...estado.cartera.map((c) => el('option', { value: c.slug, texto: c.name })),
  ]);

  const filtros = [
    ['todos', 'Todos los sitios'],
    ['alarmas', 'Con alarmas'],
    ['inventario', 'Con dispositivos'],
    ['vacios', 'Sin dispositivos'],
  ];
  const servicios = [
    ['operational', 'Operativos'],
    ['commissioning', 'En puesta en marcha'],
    ['maintenance', 'En mantenimiento'],
    ['planned', 'Planificados'],
  ];
  const selectorEstadoMovil = el('select', {
    id: 'sm-estado-mobile', clase: 'sm-estado-mobile',
    'aria-label': 'Filtrar emplazamientos por estado',
  }, [
    el('optgroup', { label: 'Vista de sitios' },
      filtros.map(([valor, texto]) => el('option', { value: valor, texto }))),
    el('optgroup', { label: 'Estado operativo' },
      servicios.map(([valor, texto]) => el('option', { value: valor, texto }))),
  ]);
  const opcion = ([valor, texto]) =>
    el('label', { clase: 'sm-opcion-filtro' }, [
      el('input', { type: 'radio', name: 'sm-estado', value: valor,
                    checked: vista.estado === valor }),
      el('span', { texto }),
      el('b', { dataConteo: valor, texto: '0' }),
    ]);
  const opcionesEstado = el('div', { clase: 'sm-filtros-estado' }, filtros.map(opcion));
  const opcionesServicio = el('div', { clase: 'sm-filtros-estado' }, servicios.map(opcion));

  const lateral = el('aside', { clase: 'sm-filtros', 'aria-label': 'Filtros de emplazamientos' }, [
    el('div', { clase: 'sm-busqueda' }, [
      el('span', { texto: '⌕', 'aria-hidden': 'true' }),
      el('input', { id: 'sm-buscar', type: 'search', value: vista.consulta,
                    placeholder: 'Buscar cliente o sitio…', autocomplete: 'off',
                    'aria-label': 'Buscar cliente o emplazamiento' }),
    ]),
    el('div', { clase: 'sm-filtro-cliente' }, [
      el('span', { clase: 'sm-filtro-titulo', texto: 'Clientes' }),
      selectorCliente,
    ]),
    selectorEstadoMovil,
    el('section', { clase: 'sm-grupo' }, [
      el('h2', { texto: 'Vista de sitios' }),
      opcionesEstado,
    ]),
    el('section', { clase: 'sm-grupo' }, [
      el('h2', { texto: 'Estado operativo' }),
      opcionesServicio,
    ]),
    el('section', { clase: 'sm-grupo sm-resumen-global' }, [
      el('h2', { texto: 'Cartera' }),
      el('div', {}, [
        el('span', { texto: 'Clientes accesibles' }),
        el('b', { texto: String(estado.cartera.length) }),
      ]),
      el('div', {}, [
        el('span', { texto: 'Alertas activas' }),
        el('b', {
          clase: estado.cartera.some((c) => Number(c.counts?.activeAlerts || 0)) ? 'alarma' : '',
          texto: String(estado.cartera.reduce((n, c) => n + Number(c.counts?.activeAlerts || 0), 0)),
        }),
      ]),
    ]),
    el('button', {
      id: 'sm-limpiar', clase: 'sm-limpiar', type: 'button',
      texto: 'Limpiar filtros', 'aria-label': 'Limpiar filtros',
    }),
  ]);

  const herramientas = el('header', { clase: 'sm-herramientas' }, [
    el('div', {}, [
      el('span', { clase: 'sm-eyebrow', texto: 'Cartera operativa' }),
      el('h1', { id: 'sm-titulo', texto: 'Todos los emplazamientos' }),
      el('p', { id: 'sm-subtitulo', texto: '0 emplazamientos visibles' }),
    ]),
    el('div', { clase: 'sm-modos', role: 'group', 'aria-label': 'Modo de visualización' }, [
      el('button', { type: 'button', dataModo: 'rejilla', title: 'Vista de tarjetas',
                     clase: vista.modo === 'rejilla' ? 'activo' : '', texto: '▦' }),
      el('button', { type: 'button', dataModo: 'lista', title: 'Vista de lista',
                     clase: vista.modo === 'lista' ? 'activo' : '', texto: '☷' }),
    ]),
  ]);

  const resultados = el('div', { id: 'sm-resultados', clase: 'sm-resultados' });
  const lienzo = el('section', { clase: 'sm-lienzo' }, [herramientas, resultados]);
  vaciar(caja).appendChild(el('div', { clase: 'site-manager' }, [lateral, lienzo]));

  selectorCliente.value = vista.cliente;
  selectorEstadoMovil.value = vista.estado;
  const repinta = () => pintaCarteraResultados(caja);
  document.getElementById('sm-buscar').addEventListener('input', (ev) => {
    vista.consulta = ev.target.value;
    repinta();
  });
  selectorCliente.addEventListener('change', (ev) => {
    vista.cliente = ev.target.value;
    repinta();
  });
  opcionesEstado.addEventListener('change', (ev) => {
    if (ev.target.name !== 'sm-estado') return;
    vista.estado = ev.target.value;
    selectorEstadoMovil.value = vista.estado;
    repinta();
  });
  opcionesServicio.addEventListener('change', (ev) => {
    if (ev.target.name !== 'sm-estado') return;
    vista.estado = ev.target.value;
    selectorEstadoMovil.value = vista.estado;
    repinta();
  });
  selectorEstadoMovil.addEventListener('change', (ev) => {
    vista.estado = ev.target.value;
    const radio = document.querySelector(
      `input[name="sm-estado"][value="${vista.estado}"]`
    );
    if (radio) radio.checked = true;
    repinta();
  });
  document.querySelector('.sm-modos').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-modo]');
    if (!b) return;
    vista.modo = b.dataset.modo;
    document.querySelectorAll('.sm-modos button').forEach((x) =>
      x.classList.toggle('activo', x.dataset.modo === vista.modo));
    repinta();
  });
  document.getElementById('sm-limpiar').addEventListener('click', () => {
    vista.consulta = '';
    vista.cliente = '';
    vista.estado = 'todos';
    document.getElementById('sm-buscar').value = '';
    selectorCliente.value = '';
    selectorEstadoMovil.value = 'todos';
    const radio = document.querySelector('input[name="sm-estado"][value="todos"]');
    if (radio) radio.checked = true;
    repinta();
  });
  repinta();
}

function filasCartera() {
  const filas = [];
  for (const cliente of estado.cartera) {
    const sitios = cliente.sites || [];
    if (!sitios.length) {
      filas.push({ cliente, sitio: null, nodes: 0, networks: 0, alerts: 0 });
      continue;
    }
    for (const sitio of sitios) {
      filas.push({
        cliente, sitio,
        nodes: Number(sitio.nodes || 0),
        networks: Number(sitio.networks || 0),
        alerts: Number(sitio.active_alerts || 0),
      });
    }
  }
  return filas;
}

function estadoFila(fila) {
  if (fila.cliente.status !== 'active') return 'suspendido';
  if (fila.alerts) return 'alarmas';
  if (fila.nodes) return 'inventario';
  return 'vacios';
}

function estadoServicio(fila) {
  if (fila.cliente.status !== 'active') return { clase: 'suspendido', texto: 'Suspendido' };
  if (!fila.sitio) return { clase: 'planned', texto: 'Sin emplazamiento' };
  const estados = {
    planned: { clase: 'planned', texto: 'Planificado' },
    commissioning: { clase: 'commissioning', texto: 'Puesta en marcha' },
    operational: { clase: 'operational', texto: 'Operativo' },
    maintenance: { clase: 'maintenance', texto: 'Mantenimiento' },
    retired: { clase: 'retired', texto: 'Retirado' },
  };
  return estados[fila.sitio.service_status] || estados.planned;
}

function coincideEstado(fila, filtro) {
  if (filtro === 'todos') return true;
  // Son condiciones que se solapan: un sitio con alarmas tambien puede
  // tener dispositivos. `estadoFila()` sigue decidiendo el color prioritario
  // de la tarjeta, pero no debe convertir estos filtros en categorias
  // excluyentes.
  if (filtro === 'alarmas') return fila.alerts > 0;
  if (filtro === 'inventario') return fila.nodes > 0;
  if (filtro === 'vacios') return fila.nodes === 0;
  const actual = fila.sitio ? (fila.sitio.service_status || 'planned') : 'planned';
  return actual === filtro;
}

function coincideFila(fila, consulta) {
  if (!consulta) return true;
  const q = consulta.trim().toLocaleLowerCase('es');
  return fila.cliente.name.toLocaleLowerCase('es').includes(q) ||
    fila.cliente.slug.toLocaleLowerCase('es').includes(q) ||
    (fila.sitio && (fila.sitio.name.toLocaleLowerCase('es').includes(q) ||
      fila.sitio.slug.toLocaleLowerCase('es').includes(q)));
}

function tarjetaEmplazamiento(fila) {
  const { cliente, sitio, nodes, networks, alerts } = fila;
  const status = estadoFila(fila);
  const servicio = estadoServicio(fila);
  const disponible = cliente.status === 'active';
  const titulo = sitio ? sitio.name : 'Sin emplazamientos';
  const subtitulo = sitio ? sitio.slug : 'Este cliente aún no tiene sitios';
  return el('article', { clase: `sm-tarjeta ${status} servicio-${servicio.clase}` }, [
    el('button', {
      type: 'button', clase: 'sm-tarjeta-abrir',
      dataAccion: disponible ? 'cambiar-contexto' : null,
      dataCliente: disponible ? cliente.slug : null,
      dataSitio: disponible && sitio ? sitio.slug : '',
      title: disponible ? `Abrir ${titulo}` : 'Cliente suspendido',
    }, [
      el('span', { clase: 'sm-tarjeta-cabecera' }, [
        el('span', { clase: 'sm-site-identidad' }, [
          el('strong', { texto: titulo }),
          el('small', { texto: subtitulo }),
        ]),
        alerts ? el('span', { clase: 'sm-alerta', texto: `▲ ${alerts}`,
                              title: 'Alertas activas' }) :
          el('span', { clase: `sm-ok ${servicio.clase}`, texto: servicio.texto }),
      ]),
      el('span', { clase: 'sm-cliente-linea' }, [
        el('span', { clase: 'sm-avatar', texto: cliente.name.slice(0, 2).toUpperCase() }),
        el('span', {}, [
          el('strong', { texto: cliente.name }),
          el('small', { texto: `${cliente.slug} · ${rolLegible(cliente.role)}` }),
        ]),
      ]),
      el('span', { clase: 'sm-estado-barra', 'aria-hidden': 'true' }, [
        el('i', { clase: alerts ? 'alarmas' : servicio.clase }),
      ]),
      el('span', { clase: 'sm-inventario' }, [
        el('span', {}, [el('b', { texto: String(nodes) }), el('small', { texto: 'Dispositivos' })]),
        el('span', {}, [el('b', { texto: String(networks) }), el('small', { texto: 'Redes LoRa' })]),
        el('span', {}, [el('b', { texto: String(alerts) }), el('small', { texto: 'Alertas' })]),
      ]),
      el('span', { clase: 'sm-tarjeta-pie' }, [
        el('span', { texto: cliente.deploymentProfile === 'on_premise' ? 'On-premise' : 'Cloud gestionado' }),
        el('strong', { texto: disponible ? 'Abrir →' : 'No disponible' }),
      ]),
    ]),
  ]);
}

function pintaCarteraResultados(caja) {
  const vista = estado.carteraVista;
  const todas = filasCartera();
  const conteos = {
    todos: todas.length,
    alarmas: todas.filter((f) => f.alerts > 0).length,
    inventario: todas.filter((f) => f.nodes > 0).length,
    vacios: todas.filter((f) => f.nodes === 0).length,
    operational: todas.filter((f) => f.sitio?.service_status === 'operational').length,
    commissioning: todas.filter((f) => f.sitio?.service_status === 'commissioning').length,
    maintenance: todas.filter((f) => f.sitio?.service_status === 'maintenance').length,
    planned: todas.filter((f) => !f.sitio || !f.sitio.service_status ||
      f.sitio.service_status === 'planned').length,
  };
  caja.querySelectorAll('[data-conteo]').forEach((n) => {
    n.textContent = String(conteos[n.dataset.conteo] || 0);
  });
  const visibles = todas.filter((f) =>
    (!vista.cliente || f.cliente.slug === vista.cliente) &&
    coincideEstado(f, vista.estado) &&
    coincideFila(f, vista.consulta)
  );
  const resultados = vaciar(document.getElementById('sm-resultados'));
  resultados.className = `sm-resultados ${vista.modo}`;
  document.getElementById('sm-subtitulo').textContent =
    `${visibles.length} de ${todas.length} emplazamientos visibles`;
  for (const fila of visibles) resultados.appendChild(tarjetaEmplazamiento(fila));
  const puedeCrear = puede(estado.sesion.role, 'sitio.crear') &&
    (!vista.cliente || vista.cliente === estado.sesion.tenant.slug) &&
    vista.estado === 'todos' && !vista.consulta;
  if (puedeCrear) {
    resultados.appendChild(el('article', { clase: 'sm-tarjeta sm-nuevo-sitio' }, [
      el('button', { type: 'button', clase: 'sm-nuevo-sitio-boton',
                     dataAccion: 'crear-sitio' }, [
        el('span', { clase: 'sm-nuevo-icono', texto: '+' }),
        el('strong', { texto: 'Crear un nuevo sitio' }),
        el('small', { texto: estado.sesion.tenant.name }),
      ]),
    ]));
  }
  if (!visibles.length && !puedeCrear) {
    resultados.appendChild(el('div', { clase: 'sm-sin-resultados' }, [
      el('span', { texto: '⌕' }),
      el('strong', { texto: 'No hay emplazamientos que coincidan' }),
      el('p', { texto: 'Cambia los filtros o prueba otra búsqueda.' }),
    ]));
  }
}

// ---------------------------------------------------------------------
// Reloj de vigilancia
//
// Corre siempre. Toca el contador de la cabecera, la banda de alarma y —si
// la sección del mapa está registrada— sus capas. Nada más.
// ---------------------------------------------------------------------
let relojId = null;

async function late() {
  let d;
  try {
    d = await pide('/api/overview');
  } catch {
    // Un fallo del reloj no puede tumbar el panel ni vaciar la sección.
    return;
  }
  estado.ultimoOverview = d;

  const badge = vaciar(document.getElementById('alarm-badge'));
  const n = d.counts.activeAlerts;
  if (n) {
    const simuladas = (d.alerts || []).filter((a) => a.simulated).length;
    badge.appendChild(el('a', {
      href: conSitio('#/mapa'), clase: 'chip chip-alarm',
      texto: simuladas
        ? `${n} alertas · ${simuladas} simuladas`
        : `${n} alerta${n === 1 ? '' : 's'} activa${n === 1 ? '' : 's'}`,
    }));
  } else {
    badge.appendChild(el('span', {
      clase: 'dim',
      texto: `${d.counts.online}/${d.counts.total} en línea` +
             (d.counts.planned ? ` · ${d.counts.planned} planif.` : ''),
    }));
  }

  pintaBanda(d);

  const mapa = secciones.get('mapa');
  if (mapa && mapa.late) {
    try { mapa.late(d, estado); } catch (e) { console.warn('[mapa] refresco', e); }
  }
}

// Banda de alarma. Está FUERA de la sección y fuera del ámbito de sitio: es
// la que garantiza que un fuego de otro emplazamiento se vea aunque estés
// mirando la tabla de nodos de otro monte. Es un ENLACE, nunca una
// redirección: si el panel navegase solo, el instalador perdería el
// formulario que estaba rellenando.
function pintaBanda(d) {
  const banda = document.getElementById('banda');
  const todas = d.alerts || [];
  const activas = todas.filter((a) => !a.simulated);
  if (!activas.length) { banda.hidden = true; vaciar(banda); return; }

  vaciar(banda);
  const fuera = estado.sitio
    ? activas.filter((a) => a.site !== estado.sitio.slug) : [];
  const distingueSimuladas = todas.length !== activas.length;
  const texto = activas.length === 1
    ? `Alarma${distingueSimuladas ? ' real' : ''} activa en ${activas[0].node ? activas[0].node.name : 'un nodo'}`
    : `${activas.length} alarmas${distingueSimuladas ? ' reales' : ''} activas`;

  banda.appendChild(el('span', { clase: 'banda-punto' }));
  banda.appendChild(el('strong', { texto }));
  if (fuera.length) {
    banda.appendChild(el('span', {
      clase: 'banda-fuera',
      texto: fuera.length === activas.length
        ? '— en otro emplazamiento'
        : `— ${fuera.length} en otro emplazamiento`,
    }));
  }
  banda.appendChild(el('a', { href: conSitio('#/mapa'), texto: 'Ver en el mapa' }));
  banda.hidden = false;
}

// ---------------------------------------------------------------------
// Panel lateral de detalle.
//
// Sustituye al popup de Leaflet, y ese es el motivo fuerte para tenerlo: el
// popup vive dentro del marcador, y el refresco del mapa lo destruía cada
// 5 s con el botón de acusar recibo dentro. Un panel del armazón no lo
// destruye nadie.
// ---------------------------------------------------------------------
function panel(titulo, hijos, acciones) {
  const p = document.getElementById('panel');
  const cuerpo = vaciar(document.getElementById('panel-cuerpo'));
  document.getElementById('panel-titulo').textContent = titulo;
  for (const h of [].concat(hijos || [])) if (h) cuerpo.appendChild(h);
  const pie = vaciar(document.getElementById('panel-pie'));
  for (const a of acciones || []) {
    if (a.href) pie.appendChild(el('a', { clase: a.clase || 'btn-mini', href: a.href, texto: a.texto }));
    else {
      const b = el('button', { clase: a.clase || 'btn-mini', texto: a.texto });
      b.addEventListener('click', () => a.accion(cerrarPanel));
      pie.appendChild(b);
    }
  }
  p.hidden = false;
}

function cerrarPanel() {
  document.getElementById('panel').hidden = true;
  vaciar(document.getElementById('panel-cuerpo'));
}

async function cargaCartera() {
  try {
    estado.cartera = (await pide('/api/auth/portfolio')).clients || [];
  } catch {
    // El panel sigue siendo util si el resumen falla: como minimo conserva
    // el cliente de la sesion y la navegacion interna.
    estado.cartera = [{
      ...estado.sesion.tenant, role: estado.sesion.role, status: 'active',
      current: true, sites: [], counts: { sites: 0, networks: 0, nodes: 0, activeAlerts: 0 },
    }];
  }
}

// La lista de emplazamientos alimenta el selector de la cabecera. Se carga
// al arrancar y se refresca cuando una vista crea o borra uno: sin esto, el
// sitio recien creado no aparece en el selector hasta recargar la pagina.
async function cargaSitios() {
  try {
    estado.sitios = (await pide('/api/sites')).sites || [];
  } catch {
    estado.sitios = [];
  }
  const actual = estado.cartera.find((c) => c.slug === estado.sesion.tenant.slug);
  if (actual) {
    actual.sites = estado.sitios.filter((s) => !s.archived_at);
    actual.counts = {
      sites: actual.sites.length,
      networks: actual.sites.reduce((n, s) => n + Number(s.networks || 0), 0),
      nodes: actual.sites.reduce((n, s) => n + Number(s.nodes || 0), 0),
      activeAlerts: actual.sites.reduce((n, s) => n + Number(s.active_alerts || 0), 0),
    };
  }
  pintaSelectorSitio();
}

// ---------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------
async function ruta() {
  const inicio = estado.cartera.length > 1 ? '/cartera' : '/inicio';
  const bruto = window.location.hash.replace(/^#/, '') || inicio;
  const [camino, consulta] = bruto.split('?');
  const params = new URLSearchParams(consulta || '');
  const trozos = camino.split('/').filter(Boolean);
  const id = trozos[0] || 'mapa';

  // El sitio activo sale de la URL. Si el slug no existe (enlace viejo, sitio
  // archivado), se cae a «todos» con un aviso en vez de dejar la pantalla
  // vacía sin explicación.
  const pedido = params.get('site') || '';
  if (pedido) {
    const s = estado.sitios.find((x) => x.slug === pedido && !x.archived_at);
    if (s) estado.sitio = s;
    else {
      estado.sitio = null;
      aviso(`El emplazamiento "${pedido}" no existe o está archivado: se muestran todos.`,
            'aviso');
    }
  } else {
    estado.sitio = null;
  }

  const def = secciones.get(id) || secciones.get('mapa') ||
              secciones.values().next().value;
  if (!def) return;   // ninguna seccion registrada: no hay nada que montar
  estado.vista = def.id;
  estado.params = params;
  estado.ruta = trozos;

  const esSiteManager = def.id === 'cartera';
  document.body.classList.toggle('modo-site-manager', esSiteManager);
  document.getElementById('topbar-title').hidden = !esSiteManager;

  pintaRail();
  pintaSelectorSitio();
  cerrarPanel();
  // Y el diálogo también. Ojo con la regla 2: lo que NO puede cerrar un modal
  // es el RELOJ (cerraría el token de ingesta antes de que nadie lo copie).
  // Una navegación es otra cosa: la ha pedido la persona. Sin esto, una frase
  // de paso de la custodia revelada en su diálogo se quedaba en pantalla al
  // volver atrás con el navegador, encima de otra sección.
  R.cerrarModal();

  const caja = document.getElementById('vista');
  const mapa = document.getElementById('mapa-vivo');

  // El mapa se muestra u oculta; NUNCA se saca del DOM (ver regla 3).
  const esMapa = !!def.esMapa;
  mapa.hidden = !esMapa;
  caja.hidden = esMapa;

  if (esMapa) {
    if (def.muestra) def.muestra(estado);
    if (estado.ultimoOverview && def.late) def.late(estado.ultimoOverview, estado);
    return;
  }

  vaciar(caja).appendChild(el('p', { clase: 'cargando', texto: 'Cargando…' }));
  try {
    await def.monta(caja, { estado, sitio: estado.sitio, params, ruta: trozos,
                            qSitio, navega, recarga, panel, cerrarPanel });
    // Una vista puede pintar con vaciar(caja) —y entonces el marcador se va
    // con el resto— o añadiendo a lo que ya hay. En el segundo caso el
    // "Cargando…" se quedaba fijo sobre la vista ya pintada. Se retira aquí,
    // no en cada sección: es responsabilidad de quien lo puso.
    for (const viejo of [...caja.querySelectorAll(':scope > .cargando')]) viejo.remove();
  } catch (e) {
    vaciar(caja).appendChild(bloque('No se ha podido cargar', [
      nota(e.message, 'error'),
      el('button', { clase: 'btn-mini', dataAccion: 'recargar', texto: 'Reintentar' }),
    ]));
  }
}

// ---------------------------------------------------------------------
// Despacho de acciones.
//
// UN solo listener delegado para todo el panel, en vez de uno por fichero de
// vistas: con dos listeners sueltos, una acción de una sección se dispara
// estando en otra. Aquí se resuelve contra la sección ACTIVA.
// ---------------------------------------------------------------------
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest && ev.target.closest('[data-accion]');
  if (!b) return;
  const nombre = b.dataset.accion;

  if (nombre === 'recargar') { recarga(); return; }
  if (nombre === 'cerrar-panel') { cerrarPanel(); return; }
  if (nombre === 'cambiar-contexto') {
    try { await cambiaContexto(b.dataset.cliente, b.dataset.sitio || ''); }
    catch (e) { aviso(e.message, 'error'); }
    return;
  }

  const def = secciones.get(estado.vista);
  const fn = def && def.acciones && def.acciones[nombre];
  if (!fn) return;
  try {
    await fn(b, { estado, sitio: estado.sitio, params: estado.params,
                  ruta: estado.ruta, qSitio, navega, recarga, panel, cerrarPanel });
  } catch (e) {
    aviso(e.message, 'error');
  }
});

// ---------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------
async function arranca() {
  try {
    estado.sesion = await pide('/api/auth/me');
  } catch {
    return;   // pide() ya ha llevado al login
  }
  document.getElementById('user-name').textContent =
    `${estado.sesion.email} · ${estado.sesion.role}`;
  document.getElementById('user-avatar').textContent =
    String(estado.sesion.email || 'U').slice(0, 1).toUpperCase();
  pintaSelectorCliente();

  await cargaCartera();
  await cargaSitios();

  document.getElementById('context-switch').addEventListener('click', abreContexto);
  document.getElementById('contexto-cerrar').addEventListener('click', cierraContexto);
  document.getElementById('contexto-filtro').addEventListener('input', (ev) => {
    pintaContextoLista(ev.target.value.trim());
  });
  document.getElementById('contexto-fondo').addEventListener('click', (ev) => {
    if (ev.target.id === 'contexto-fondo') cierraContexto();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !document.getElementById('contexto-fondo').hidden) {
      cierraContexto();
    }
  });

  document.getElementById('logout-btn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    window.location.href = '/login.html';
  });

  window.addEventListener('hashchange', ruta);
  await ruta();

  // El reloj arranca DESPUÉS de la primera pintada, para que la carga inicial
  // no compita con él por el mismo /api/overview.
  await late();
  relojId = setInterval(late, 5000);
}

R.armazon = { registra, estado, navega, recarga, qSitio, conSitio, panel, cerrarPanel,
              late, secciones, cargaSitios, cargaCartera, cambiaContexto };

document.addEventListener('DOMContentLoaded', arranca);
})();
