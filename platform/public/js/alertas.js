'use strict';
// Historial de alarmas.
//
// Por qué existe: hasta ahora una alarma sólo se veía y se acusaba desde el
// mapa, que pinta las ACTIVAS. Cuando pasaba, desaparecía del panel y no había
// forma de responder a «qué ocurrió el 14 de julio, quién lo vio, a qué hora
// salieron los avisos». Eso es trazabilidad, una de las cinco dimensiones del
// Esquema Nacional de Seguridad, y sin poder enseñarla no se sostiene un
// acuerdo de nivel de servicio.
//
// El emplazamiento activo NO filtra esta lista (regla de oro: el sitio
// reencuadra el inventario, nunca las alarmas), pero cada fila dice de qué
// emplazamiento es, que es la razón por la que el servidor manda el sitio
// dentro de cada evento.
(() => {
const R = window.RCR;
const A = R.armazon;
const { el, pide, puede, aviso, tabla, bloque, nota, etiqueta, campo,
        fmtFecha, fmtTime, TIPO_EVENTO, ESTADO_EVENTO, TIPO_ALARMA_NUM } = R;

const PAGINA = 50;

// Estado de la paginación. Vive en el módulo y se REINICIA en cada montaje:
// si sobreviviera entre navegaciones, volver a «Alarmas» enseñaría una lista
// vieja sin decirlo, y el reloj de 5 s no repinta esta sección para arreglarlo.
let cargadas = [];
let siguienteCursor = null;
let filtro = { simuladas: 'no', estado: 'todos' };

function titulo(texto, subtitulo) {
  return el('header', { clase: 'ops-titulo' }, [el('div', {}, [
    el('h1', { texto }), subtitulo ? el('p', { texto: subtitulo }) : null,
  ])]);
}

function chipEstado(x) {
  return etiqueta(ESTADO_EVENTO[x.status] || x.status,
    x.status === 'active' ? 'alarm' : x.status === 'acknowledged' ? 'warn' : 'dim');
}

// El foco térmico viene de fire_estimates, que es la extensión del perfil de
// cámara: puede no existir, y entonces no se inventa.
function bloqueFoco(x) {
  if (x.max_temp_c == null && x.fire_lat == null) return null;
  const dl = el('dl', { clase: 'datos' });
  const d = (k, v) => { dl.appendChild(el('dt', { texto: k }));
                        dl.appendChild(el('dd', { texto: v })); };
  if (x.alarm_type != null) d('Tipo de alarma', TIPO_ALARMA_NUM[x.alarm_type] || String(x.alarm_type));
  if (x.max_temp_c != null) d('Temperatura máxima', `${x.max_temp_c} °C`);
  if (x.camera_id != null) d('Cámara', String(x.camera_id));
  if (x.pixel_x != null) d('Píxel térmico', `${x.pixel_x}, ${x.pixel_y}`);
  if (x.fire_lat != null) {
    d('Foco estimado', `${Number(x.fire_lat).toFixed(5)}, ${Number(x.fire_lon).toFixed(5)}`);
    if (x.fire_dist_m != null) d('Distancia', `${Math.round(x.fire_dist_m)} m`);
    if (x.fire_bearing != null) d('Rumbo', `${Math.round(x.fire_bearing)}°`);
    if (x.fire_unc_m != null) d('Incertidumbre', `±${Math.round(x.fire_unc_m)} m`);
  }
  const hijos = [dl];
  // optical_axis_only significa que NO hubo calibración de píxel: la
  // estimación es la dirección en la que mira la cámara, no el punto. Decirlo
  // importa: sobre un mapa, un punto y una dirección se leen igual.
  if (x.optical_axis_only) {
    hijos.push(nota('Estimación por eje óptico: es la dirección en la que apunta la cámara, ' +
      'no un punto calibrado. No la trate como coordenada del foco.', 'aviso'));
  }
  return bloque('Foco térmico estimado', hijos);
}

// Rastro de avisos. La ruta exige admin, así que a un operador o a un viewer
// no se le pide: se le dice que no puede verlo, en vez de enseñarle un error.
async function bloqueRastro(x, rol) {
  if (!puede(rol, 'avisos.gestionar')) {
    return nota('El rastro de avisos enviados sólo lo ve quien administra los avisos.', 'info');
  }
  let d;
  try {
    d = await pide(`/api/notification-deliveries?event=${encodeURIComponent(x.id)}`);
  } catch (e) {
    return nota('No se ha podido leer el rastro de avisos: ' + e.message, 'error');
  }
  const filas = (d.deliveries || []).map((y) => {
    const tr = el('tr');
    tr.appendChild(el('td', { clase: 'num', texto: String(y.step_order) }));
    tr.appendChild(el('td', {}, [el('span', { texto: y.channel }),
      el('small', { clase: 'ayuda', texto: `${y.channel_kind} · ${y.target_snapshot}` })]));
    tr.appendChild(el('td', { texto: y.status }));
    tr.appendChild(el('td', { texto: y.sent_at ? fmtFecha(y.sent_at) : fmtFecha(y.scheduled_at) }));
    tr.appendChild(el('td', { texto: y.error_code || '—' }));
    return tr;
  });
  return bloque('Avisos enviados', [filas.length
    ? tabla(['Paso', 'Canal', 'Estado', 'Momento', 'Motivo'], filas)
    : nota('Esta alarma no generó ningún aviso: cuando ocurrió no había política de escalado ' +
           'que la cubriera.', 'aviso')]);
}

async function panelAlarma(x, ctx) {
  const rol = ctx.estado.sesion.role;
  const dl = el('dl', { clase: 'datos' });
  const d = (k, v) => { dl.appendChild(el('dt', { texto: k }));
                        dl.appendChild(typeof v === 'string' ? el('dd', { texto: v })
                                                             : el('dd', {}, [v])); };
  d('Evento', TIPO_EVENTO[x.kind] || x.kind);
  d('Estado', chipEstado(x));
  d('Severidad', x.severity);
  d('Nodo', `${x.node_name || 'sin nombre'} (${x.network_slug}/${x.origin_id})`);
  d('Emplazamiento', x.site_name || x.site || '—');
  d('Primera detección', fmtFecha(x.first_seen));
  d('Última señal', `${fmtFecha(x.last_seen)} · ${fmtTime(x.last_seen)}`);
  // deliveries/gateways/hops son del transporte por radio: cuántas copias del
  // mismo evento físico llegaron y por cuántos saltos. Es lo que distingue
  // «la malla funcionó» de «llegó de milagro por un solo camino».
  d('Copias recibidas', String(x.deliveries == null ? '—' : x.deliveries));
  if (x.gateways != null) d('Routers que la entregaron', String(x.gateways));
  if (x.hops != null) d('Saltos', String(x.hops));
  if (x.rssi != null) d('RSSI', `${x.rssi} dBm`);
  if (x.snr != null) d('SNR', `${x.snr} dB`);
  if (x.duty_remaining_s != null) d('Presupuesto de emisión al emitir', `${x.duty_remaining_s} s`);
  d('Acuse', x.acked_at
    ? `${fmtFecha(x.acked_at)}${x.acked_por ? ' · ' + x.acked_por : ' · autor no registrado'}`
    : 'sin acusar');
  d('Identificador', x.id);

  const hijos = [dl];
  if (x.simulated) {
    hijos.push(nota('SIMULADA: el nodo marcó este evento como simulacro. No corresponde a un ' +
      'incendio y no debe comunicarse a emergencias.', 'aviso'));
  }
  const foco = bloqueFoco(x);
  if (foco) hijos.push(foco);
  hijos.push(await bloqueRastro(x, rol));

  const acciones = [];
  if (x.status === 'active' && puede(rol, 'alerta.acusar')) {
    acciones.push({ texto: 'Acusar recibo', clase: 'btn-mini', accion: async (cerrar) => {
      try {
        await pide(`/api/alerts/${x.id}/ack`, { cuerpo: {} });
        aviso('Alarma acusada.');
        cerrar();
        A.recarga();
      } catch (e) { aviso(e.message, 'error'); }
    } });
  }
  acciones.push({ texto: 'Cerrar', accion: (cerrar) => cerrar() });
  A.panel(`Alarma · ${TIPO_EVENTO[x.kind] || x.kind}`, hijos, acciones);
}

function visibles() {
  return cargadas.filter((x) => {
    if (filtro.simuladas === 'no' && x.simulated) return false;
    if (filtro.simuladas === 'solo' && !x.simulated) return false;
    if (filtro.estado !== 'todos' && x.status !== filtro.estado) return false;
    return true;
  });
}

async function trae(caja, ctx) {
  const q = `/api/alerts?limit=${PAGINA}` +
            (siguienteCursor ? `&before=${encodeURIComponent(siguienteCursor)}` : '');
  const d = await pide(q);
  // Se ANEXA. El cursor del servidor es last_seen y puede repetirse entre
  // páginas si dos eventos comparten el instante, así que se descartan los
  // identificadores ya cargados en vez de fiarse del cursor.
  const conocidos = new Set(cargadas.map((x) => x.id));
  for (const x of d.alerts || []) if (!conocidos.has(x.id)) cargadas.push(x);
  siguienteCursor = d.nextBefore || null;
  pinta(caja, ctx);
}

function pinta(caja, ctx) {
  const lista = visibles();
  const cuerpo = el('div');

  const filas = lista.map((x) => {
    const tr = el('tr', { clase: x.status === 'active' && !x.simulated ? 'fila-alarma' : '' });
    tr.appendChild(el('td', {}, [el('span', { texto: fmtFecha(x.last_seen) }),
      el('small', { clase: 'ayuda', texto: fmtTime(x.last_seen) })]));
    tr.appendChild(el('td', {}, [el('span', { texto: TIPO_EVENTO[x.kind] || x.kind }),
      x.simulated ? etiqueta('SIMULADA', 'dim') : null]));
    tr.appendChild(el('td', {}, [el('span', { texto: x.node_name || `Nodo ${x.origin_id}` }),
      el('small', { clase: 'ayuda', texto: `${x.network_slug} / ${x.origin_id}` })]));
    tr.appendChild(el('td', { texto: x.site_name || x.site || '—' }));
    tr.appendChild(el('td', {}, [chipEstado(x)]));
    tr.appendChild(el('td', { texto: x.acked_at
      ? (x.acked_por || 'sin autor registrado') : '—' }));
    tr.appendChild(el('td', { clase: 'acciones' }, [el('button', {
      clase: 'btn-mini', dataAccion: 'detalle-alarma', dataId: x.id, texto: 'Detalle' })]));
    return tr;
  });

  const f = el('form', { clase: 'form form-ancho', id: 'form-filtro-alarmas' });
  f.appendChild(campo({ nombre: 'simuladas', etiqueta: 'Simulaciones', tipo: 'select',
    valor: filtro.simuladas, opciones: [
      { valor: 'no', texto: 'Sólo alarmas reales' },
      { valor: 'todas', texto: 'Reales y simuladas' },
      { valor: 'solo', texto: 'Sólo simulaciones' }] }));
  f.appendChild(campo({ nombre: 'estado', etiqueta: 'Estado', tipo: 'select',
    valor: filtro.estado, opciones: [
      { valor: 'todos', texto: 'Cualquiera' },
      { valor: 'active', texto: 'Activas' },
      { valor: 'acknowledged', texto: 'Acusadas' },
      { valor: 'cleared', texto: 'Rearmadas' }] }));
  f.addEventListener('change', () => {
    filtro = { simuladas: f.elements.simuladas.value, estado: f.elements.estado.value };
    pinta(caja, ctx);
  });
  // Honestidad sobre el filtro: la API no filtra por estos campos, así que
  // esto recorta lo YA cargado. Sin decirlo, «0 activas» se leería como «no
  // hay ninguna activa» cuando sólo significa «ninguna en esta página».
  cuerpo.appendChild(bloque('Filtros', [f,
    nota('Los filtros se aplican sobre las alarmas ya cargadas, no sobre todo el histórico: ' +
         'para mirar más atrás, carga más páginas.', 'info')]));

  const masAntigua = cargadas.length ? cargadas[cargadas.length - 1].last_seen : null;
  cuerpo.appendChild(bloque('Historial', [
    filas.length
      ? tabla(['Última señal', 'Evento', 'Nodo', 'Emplazamiento', 'Estado', 'Acusada por', ''], filas)
      : nota(cargadas.length
          ? 'Ninguna de las alarmas cargadas cumple el filtro.'
          : 'Este cliente no tiene ninguna alarma registrada.', 'info'),
    el('p', { clase: 'ayuda', texto: cargadas.length
      ? `${lista.length} de ${cargadas.length} alarmas cargadas` +
        (masAntigua ? ` · la más antigua, del ${fmtFecha(masAntigua)}` : '')
      : '' }),
    siguienteCursor
      ? el('button', { clase: 'btn-mini', dataAccion: 'mas-alarmas', texto: 'Ver más antiguas' })
      : (cargadas.length ? el('p', { clase: 'ayuda', texto: 'No hay más alarmas anteriores.' }) : null),
  ]));

  R.vaciar(caja).appendChild(titulo('Alarmas',
    'Histórico completo del cliente, con quién la acusó y qué avisos salieron. ' +
    'El emplazamiento activo no filtra esta lista.'));
  caja.appendChild(cuerpo);
}

A.registra({
  id: 'alertas', titulo: 'Alarmas', necesita: 'alertas.ver', ambitoSitio: false,
  acciones: {
    // El despachador del armazon entrega (boton, ctx) con el mismo ctx que
    // recibe monta(): no hace falta reconstruirlo.
    'mas-alarmas': async (b, ctx) => {
      b.disabled = true;
      await trae(document.getElementById('vista'), ctx);
    },
    'detalle-alarma': async (b, ctx) => {
      const x = cargadas.find((y) => y.id === b.dataset.id);
      if (x) await panelAlarma(x, ctx);
    },
  },
  async monta(caja, ctx) {
    cargadas = [];
    siguienteCursor = null;
    await trae(caja, ctx);
  },
});
})();
