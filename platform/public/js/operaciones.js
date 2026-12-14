'use strict';
// Operacion diaria: portada de salud, personas y avisos. Estas vistas cierran
// APIs que ya existian pero no eran producto utilizable. El reloj global no
// repinta formularios; cada vista se recarga tras una escritura.
(() => {
const R = window.RCR;
const A = R.armazon;
const { el, pide, puede, aviso, modal, campo, valores, tabla, etiqueta, bloque,
        nota, fmtFecha, fmtTime, TIPO_EVENTO, ESTADO_EVENTO, NIVEL_SALUD } = R;
const ROL = { owner: 'Propietario', admin: 'Administrador', operator: 'Operador',
  installer: 'Instalador', viewer: 'Solo lectura' };
const ESTADO_ENTREGA = { pending: ['Pendiente','warn'], sending: ['Enviando','warn'],
  sent: ['Enviado','ok'], failed: ['Fallido','alarm'], suppressed: ['Suprimido','dim'],
  cancelled: ['Cancelado','dim'] };

function titulo(texto, subtitulo) {
  return el('header', { clase: 'ops-titulo' }, [el('div', {}, [
    el('h1', { texto }), subtitulo ? el('p', { texto: subtitulo }) : null,
  ])]);
}
function kpi(nombre, valor, detalle, tono) {
  return el('article', { clase: `ops-kpi ${tono || ''}` }, [
    el('small', { texto: nombre }), el('strong', { texto: String(valor == null ? '—' : valor) }),
    el('span', { texto: detalle || '' }),
  ]);
}

async function vistaInicio(caja) {
  const [d, overview] = await Promise.all([
    pide('/api/inicio'),
    A.estado.ultimoOverview ? Promise.resolve(A.estado.ultimoOverview) : pide('/api/overview'),
  ]);
  const flota = d.flota || {}, act = d.actividad || {}, ev = d.eventos || {};
  const nodos = (overview.nodes || []).filter((n) => n.lifecycle !== 'retired');
  // 'delayed' entra en la lista de atencion: es el primer sintoma de que un
  // poste se esta quedando sin hablar, y es justo lo que un vigilante quiere
  // ver antes de que se declare la caida.
  const nivelDe = (n) => R.nivelEfectivo(n).level;
  const conAviso = nodos.filter((n) => ['warn','offline','alarm','delayed'].includes(nivelDe(n)));
  caja.appendChild(titulo('Estado de la instalación',
    'Lo que requiere atención antes de entrar en el inventario. Los mínimos muestran el peor nodo, no la media.'));
  caja.appendChild(el('div', { clase: 'ops-kpis' }, [
    kpi('Alarmas reales', ev.activas_reales || 0,
      ev.activas_simuladas ? `${ev.activas_simuladas} simuladas aparte` : 'en todo el cliente',
      ev.activas_reales ? 'alarma' : 'ok'),
    kpi('Batería mínima', flota.bateria_minima == null ? '—' : `${flota.bateria_minima}%`,
      'peor nodo activo', flota.bateria_minima != null && flota.bateria_minima < 20 ? 'alarma' : ''),
    kpi('Emisión restante', flota.duty_minimo == null ? '—' : `${flota.duty_minimo} s`,
      'mínimo de la flota', flota.duty_minimo != null && flota.duty_minimo <= 60 ? 'alarma' : ''),
    kpi('Uplinks 24 h', act.uplinks_24h || 0,
      `${act.rechazados_24h || 0} rechazados · ${act.routers_activos || 0} routers`,
      act.rechazados_24h ? 'aviso' : ''),
  ]));
  const filasSalud = conAviso.map((n) => {
    const tr = el('tr');
    tr.appendChild(el('td', {}, [el('a', {
      href: `#/nodos/${encodeURIComponent(n.network)}/${n.id}`, texto: n.name,
    }), el('small', { clase: 'ayuda', texto: `${n.network} / ${n.id}` })]));
    tr.appendChild(el('td', { texto: n.site_name || n.site || '—' }));
    const nivel = nivelDe(n);
    tr.appendChild(el('td', {}, [etiqueta(NIVEL_SALUD[nivel] || nivel,
      nivel === 'alarm' ? 'alarm' : 'warn')]));
    tr.appendChild(el('td', { texto: n.status && n.status.battery_pct != null ? `${n.status.battery_pct}%` : '—' }));
    tr.appendChild(el('td', { texto: n.status && n.status.duty_remaining_s != null ? `${n.status.duty_remaining_s} s` : '—' }));
    tr.appendChild(el('td', { texto: fmtTime(n.status && n.status.last_seen) }));
    return tr;
  });
  caja.appendChild(bloque('Nodos que requieren atención', [filasSalud.length
    ? tabla(['Nodo','Emplazamiento','Estado','Batería','Emisión','Contacto'], filasSalud)
    : nota('No hay nodos activos con alarma, aviso, refresco retrasado ni pérdida de contacto.', 'info')]));
  const filasEventos = (d.ultimas || []).map((x) => {
    const tr = el('tr');
    tr.appendChild(el('td', {}, [el('span', { texto: TIPO_EVENTO[x.kind] || x.kind }),
      x.simulated ? etiqueta('simulada','dim') : null]));
    tr.appendChild(el('td', { texto: x.node_name || `Nodo ${x.node_addr}` }));
    tr.appendChild(el('td', { texto: x.site_name || '—' }));
    tr.appendChild(el('td', {}, [etiqueta(ESTADO_EVENTO[x.status] || x.status,
      x.status === 'active' ? 'alarm' : x.status === 'acknowledged' ? 'warn' : 'dim')]));
    tr.appendChild(el('td', { texto: fmtFecha(x.last_seen) }));
    return tr;
  });
  caja.appendChild(bloque('Últimos eventos', [filasEventos.length
    ? tabla(['Evento','Nodo','Emplazamiento','Estado','Última señal'], filasEventos)
    : nota('Aún no hay eventos registrados.', 'info'), el('div', { clase: 'ops-enlaces' }, [
      el('a', { clase: 'btn-mini', href: '#/mapa', texto: 'Abrir vigilancia' }),
      el('a', { clase: 'btn-mini', href: '#/avisos', texto: 'Revisar escalado' }),
      el('a', { clase: 'btn-mini', href: '#/nodos', texto: 'Ver dispositivos' }),
    ])]));
}

function opcionesRol(actual, sesion) {
  return Object.entries(ROL).filter(([rol]) => rol !== 'owner' || sesion.role === 'owner')
    .map(([valor, texto]) => ({ valor, texto, actual: valor === actual }));
}
async function vistaUsuarios(caja, ctx) {
  const d = await pide('/api/users');
  caja.appendChild(titulo('Personas y guardias',
    'El cliente gestiona su equipo sin depender de la consola del proveedor.'));
  const filas = (d.users || []).map((u) => {
    const yo = u.id === d.you, tr = el('tr');
    tr.appendChild(el('td', {}, [el('strong', { texto: u.display_name || u.email }),
      u.display_name ? el('small', { clase: 'ayuda', texto: u.email }) : null,
      yo ? etiqueta('tú','ok') : null, u.is_provider_staff ? etiqueta('proveedor','dim') : null]));
    const tdRol = el('td');
    const select = el('select', { clase: 'ops-select-rol', dataUsuario: u.id,
      disabled: yo || (u.role === 'owner' && ctx.estado.sesion.role !== 'owner') });
    for (const o of opcionesRol(u.role, ctx.estado.sesion)) {
      const op = el('option', { value: o.valor, texto: o.texto }); op.selected = o.actual; select.appendChild(op);
    }
    tdRol.appendChild(select); tr.appendChild(tdRol);
    tr.appendChild(el('td', { texto: fmtTime(u.last_login_at) }));
    const acc = el('td', { clase: 'acciones' });
    if (!yo) {
      acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'guardar-rol', dataUsuario: u.id, texto: 'Guardar rol' }));
      acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'quitar-usuario', dataUsuario: u.id, dataEmail: u.email, texto: 'Quitar' }));
    }
    tr.appendChild(acc); return tr;
  });
  caja.appendChild(bloque('Miembros del cliente', [tabla(['Persona','Rol','Último acceso',''], filas),
    nota('El último propietario no puede degradarse ni eliminarse. Quitar a una persona revoca sus sesiones abiertas.', 'info')]));
  const f = el('form', { clase: 'form', id: 'form-invitar' });
  f.appendChild(campo({ nombre: 'email', etiqueta: 'Correo', tipo: 'email', pista: 'guardia@cliente.es' }));
  f.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre visible (opcional)' }));
  f.appendChild(campo({ nombre: 'role', etiqueta: 'Rol', tipo: 'select', valor: 'operator', opciones: opcionesRol('operator', ctx.estado.sesion) }));
  f.appendChild(el('button', { clase: 'btn', type: 'submit', texto: 'Invitar persona' }));
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const r = await pide('/api/users', { cuerpo: valores(f) });
      if (r.password) modal('Cuenta creada', [nota(r.aviso,'aviso'), el('p', { texto: r.email }),
        el('pre', { clase: 'secreto', texto: r.password })],
        [{ texto: 'Ya la he guardado', clase: 'btn', accion: (cerrar) => cerrar() }], true);
      else aviso(r.aviso || 'Persona añadida.');
      A.recarga();
    } catch (e) { aviso(e.message, 'error'); }
  });
  caja.appendChild(bloque('Invitar una persona', [f]));
}
const ACCIONES_USUARIOS = {
  'guardar-rol': async (b) => {
    const select = document.querySelector(`select[data-usuario="${b.dataset.usuario}"]`);
    await pide(`/api/users/${b.dataset.usuario}/role`, { method: 'PATCH', cuerpo: { role: select.value } });
    aviso('Rol actualizado.'); A.recarga();
  },
  'quitar-usuario': async (b) => {
    if (!window.confirm(`Quitar a ${b.dataset.email} de este cliente?\n\nSu cuenta no se borra, pero sus sesiones se revocan.`)) return;
    await pide(`/api/users/${b.dataset.usuario}/role`, { method: 'DELETE' });
    aviso('Persona retirada del cliente.'); A.recarga();
  },
};

function segundosLegibles(n) { n = Number(n || 0); if (!n) return 'inmediato';
  if (n % 3600 === 0) return `${n/3600} h`; if (n % 60 === 0) return `${n/60} min`; return `${n} s`; }
function selectorCanal(nombre, canales, orden) {
  return campo({ nombre, etiqueta: `Paso ${orden} · canal`, tipo: 'select', opciones:
    [{ valor: '', texto: orden === 1 ? 'Selecciona un canal' : '(sin paso)' }]
      .concat(canales.map((x) => ({ valor: x.id, texto: `${x.name} · ${x.kind}` }))) });
}
async function vistaAvisos(caja, ctx) {
  const admin = puede(ctx.estado.sesion.role, 'avisos.gestionar');
  const [d, sitios, cola] = await Promise.all([pide('/api/alerting'),
    pide('/api/sites').catch(() => ({ sites: [] })),
    admin ? pide('/api/notification-deliveries?limit=50').catch(() => ({ deliveries: [] }))
          : Promise.resolve({ deliveries: [] })]);
  const canales = (d.channels || []).filter((x) => !x.archived_at && x.enabled);
  caja.appendChild(titulo('Avisos y escalado',
    'La alarma se guarda primero; correo y webhooks se entregan desde una cola durable sin bloquear la ingesta.'));
  const filasCanal = (d.channels || []).map((x) => {
    const tr = el('tr', { clase: x.archived_at ? 'fila-apagada' : '' });
    tr.appendChild(el('td', { texto: x.name })); tr.appendChild(el('td', {}, [etiqueta(x.kind, x.kind === 'email' ? 'ok' : 'plan')]));
    tr.appendChild(el('td', { texto: x.target })); tr.appendChild(el('td', {}, [x.verified_at ? etiqueta('verificado','ok') : etiqueta('pendiente','warn')]));
    const acc = el('td', { clase: 'acciones' });
    if (admin && !x.archived_at) acc.appendChild(el('button', { clase: 'btn-mini', dataAccion: 'probar-canal', dataId: x.id, dataNombre: x.name, dataTipo: x.kind, texto: 'Probar' }));
    if (admin && !x.archived_at) acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'archivar-canal', dataId: x.id, dataNombre: x.name, texto: 'Archivar' }));
    tr.appendChild(acc); return tr;
  });
  caja.appendChild(bloque('Canales', [filasCanal.length ? tabla(['Nombre','Tipo','Destino','Estado',''], filasCanal)
    : nota('No hay canales: una alarma sólo aparecerá en la plataforma.', 'aviso'),
    // Un ámbar sin explicación se lee como una avería. «Pendiente» no impide
    // nada: el canal entrega igual. Lo que demuestra la prueba es que el
    // destino existe y acepta el mensaje, y eso hay que saberlo ANTES del
    // primer incendio, no durante.
    filasCanal.length ? nota('Un canal «pendiente» SÍ entrega avisos: pendiente sólo significa ' +
      'que nadie ha comprobado todavía que el destino los acepte. Probar envía un mensaje real ' +
      'al destino, así que avisa a quien esté de guardia antes de pulsarlo.', 'info') : null]));
  const filasPolitica = (d.policies || []).map((p) => {
    const tr = el('tr', { clase: p.archived_at ? 'fila-apagada' : '' });
    tr.appendChild(el('td', { texto: p.name })); tr.appendChild(el('td', { texto: p.site_name || 'Todo el cliente' }));
    tr.appendChild(el('td', { texto: (p.event_kinds || []).length ? p.event_kinds.map((x) => TIPO_EVENTO[x] || x).join(', ') : 'Todos' }));
    tr.appendChild(el('td', { texto: (p.steps || []).map((s) => `${segundosLegibles(s.delaySeconds)} → ${s.channelName}`).join(' · ') || '—' }));
    tr.appendChild(el('td', {}, [p.stop_on_ack ? etiqueta('para con acuse','ok') : etiqueta('continúa','warn')]));
    const acc = el('td', { clase: 'acciones' });
    if (admin && !p.archived_at) acc.appendChild(el('button', { clase: 'btn-mini btn-cuidado', dataAccion: 'archivar-politica', dataId: p.id, dataNombre: p.name, texto: 'Archivar' }));
    tr.appendChild(acc); return tr;
  });
  caja.appendChild(bloque('Políticas de escalado', [filasPolitica.length
    ? tabla(['Política','Ámbito','Eventos','Escalado','Acuse',''], filasPolitica)
    : nota('No hay política activa: ninguna alarma saldrá del panel.', 'aviso')]));
  if (!admin) return;

  const fc = el('form', { clase: 'form', id: 'form-canal' });
  fc.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre', pista: 'Guardia forestal' }));
  fc.appendChild(campo({ nombre: 'kind', etiqueta: 'Tipo', tipo: 'select', valor: 'email', opciones: [{ valor: 'email', texto: 'Correo' },{ valor: 'webhook', texto: 'Webhook HTTPS' }] }));
  fc.appendChild(campo({ nombre: 'target', etiqueta: 'Destino', pista: 'guardia@cliente.es', ayuda: 'Los webhooks deben ser HTTPS, sin credenciales ni query. El worker bloquea redes privadas.' }));
  fc.appendChild(el('button', { type: 'submit', clase: 'btn', texto: 'Crear canal' }));
  fc.addEventListener('submit', async (ev) => { ev.preventDefault(); try {
    await pide('/api/notification-channels', { cuerpo: valores(fc) }); aviso('Canal creado.'); A.recarga();
  } catch (e) { aviso(e.message, 'error'); } });

  const fp = el('form', { clase: 'form form-ancho', id: 'form-politica' });
  fp.appendChild(campo({ nombre: 'name', etiqueta: 'Nombre', pista: 'Incendio sin acuse' }));
  fp.appendChild(campo({ nombre: 'site', etiqueta: 'Ámbito', tipo: 'select', opciones: [{ valor: '', texto: 'Todo el cliente' }].concat((sitios.sites || []).filter((s) => !s.archived_at).map((s) => ({ valor: s.slug, texto: s.name }))) }));
  fp.appendChild(campo({ nombre: 'eventKinds', etiqueta: 'Tipos de evento', pista: 'fire-alarm, high-temp', ayuda: 'Vacío = todos. Sepáralos por comas.' }));
  fp.appendChild(campo({ nombre: 'minSeverity', etiqueta: 'Severidad mínima', tipo: 'select', valor: 'critical', opciones: [{ valor: 'critical', texto: 'Crítica' },{ valor: 'warning', texto: 'Aviso' },{ valor: 'info', texto: 'Información' }] }));
  for (let i=1; i<=3; i++) fp.appendChild(el('div', { clase: 'ops-paso' }, [selectorCanal(`channel${i}`, canales, i), campo({ nombre: `delay${i}`, etiqueta: 'Espera (segundos)', tipo: 'number', valor: i===1 ? '0' : '', min: 0, max: 604800 })]));
  fp.appendChild(el('div', { clase: 'ops-checks' }, [
    el('label', {}, [el('input', { type: 'checkbox', name: 'stopOnAck', checked: true }), ' Detener pasos pendientes al acusar']),
    el('label', {}, [el('input', { type: 'checkbox', name: 'includeSimulated' }), ' Incluir simulaciones'])]));
  fp.appendChild(el('button', { type: 'submit', clase: 'btn', texto: 'Crear política' }));
  fp.addEventListener('submit', async (ev) => { ev.preventDefault(); const v = valores(fp), steps=[];
    for (let i=1; i<=3; i++) if (v[`channel${i}`]) steps.push({ channelId: v[`channel${i}`], delaySeconds: Number(v[`delay${i}`] || 0) });
    const cuerpo = { name: v.name, site: v.site || null, eventKinds: v.eventKinds ? v.eventKinds.split(',').map((x) => x.trim()).filter(Boolean) : [], minSeverity: v.minSeverity, steps, stopOnAck: fp.elements.stopOnAck.checked, includeSimulated: fp.elements.includeSimulated.checked };
    try { await pide('/api/alert-policies', { cuerpo }); aviso('Política creada.'); A.recarga(); } catch (e) { aviso(e.message, 'error'); }
  });
  caja.appendChild(el('div', { clase: 'ops-dos-columnas' }, [bloque('Nuevo canal',[fc]),
    bloque('Nueva política',[canales.length ? fp : nota('Crea primero al menos un canal.','aviso')])]));
  const filasCola = (cola.deliveries || []).map((x) => { const tr=el('tr'), estado=ESTADO_ENTREGA[x.status] || [x.status,'dim'];
    tr.appendChild(el('td', { texto: fmtFecha(x.created_at) })); tr.appendChild(el('td', { texto: x.policy }));
    tr.appendChild(el('td', { texto: x.channel })); tr.appendChild(el('td', {}, [etiqueta(estado[0],estado[1])]));
    tr.appendChild(el('td', { clase: 'num', texto: String(x.attempts || 0) })); tr.appendChild(el('td', { texto: x.error_code || '—' }));
    tr.appendChild(el('td', { clase: 'acciones' }, [el('button', { clase: 'btn-mini',
      dataAccion: 'rastro-aviso', dataEvento: x.event_id, texto: 'Rastro' })]));
    return tr; });
  caja.appendChild(bloque('Últimas entregas', [filasCola.length ? tabla(['Creada','Política','Canal','Estado','Intentos','Detalle',''], filasCola) : nota('La cola aún no tiene entregas.','info'),
    filasCola.length ? nota('El rastro de una alarma es la prueba de que el aviso salió, por qué canal ' +
      'y a qué hora. Es lo que hay que poder enseñar cuando alguien pregunta si el aviso llegó.', 'info') : null]));
}
// Rastro de avisos de UNA alarma, en orden cronologico. Se pide al servidor
// filtrado por evento (?event=) en vez de recortar en el cliente: la cola de
// un cliente con varios sitios puede ser larga y lo que hay que ensenar es
// completo o no vale como prueba.
async function panelRastro(eventId) {
  const d = await pide(`/api/notification-deliveries?event=${encodeURIComponent(eventId)}`);
  const filas = (d.deliveries || []).map((x) => {
    const tr = el('tr');
    const estado = ESTADO_ENTREGA[x.status] || [x.status, 'dim'];
    tr.appendChild(el('td', { clase: 'num', texto: String(x.step_order) }));
    tr.appendChild(el('td', {}, [el('span', { texto: x.channel }),
      el('small', { clase: 'ayuda', texto: `${x.channel_kind} · ${x.target_snapshot}` })]));
    tr.appendChild(el('td', {}, [etiqueta(estado[0], estado[1])]));
    tr.appendChild(el('td', { texto: fmtFecha(x.scheduled_at) }));
    tr.appendChild(el('td', { texto: x.sent_at ? fmtFecha(x.sent_at) : '—' }));
    tr.appendChild(el('td', { clase: 'num', texto: String(x.attempts || 0) }));
    tr.appendChild(el('td', { texto: x.error_code || '—' }));
    return tr;
  });
  A.panel('Rastro de avisos de la alarma', [
    filas.length
      ? tabla(['Paso','Canal','Estado','Programado','Enviado','Intentos','Motivo'], filas)
      : nota('Esta alarma no generó ningún aviso: o no había política aplicable cuando ocurrió, ' +
             'o la que había no la cubría.', 'aviso'),
    // El destino va completo aqui, sin enmascarar, a proposito: quien puede
    // abrir este panel es admin, y una prueba en la que no se ve a quien se
    // aviso no demuestra nada. La tabla de canales SI lo enmascara, porque
    // ahi tambien entra un viewer.
    filas.length ? nota('«Programado» es la hora que fijó el escalado desde la primera detección; ' +
      '«enviado», la que confirmó el transporte. Un paso suprimido significa que alguien acusó la ' +
      'alarma antes de que le llegara el turno.', 'info') : null,
  ], [{ texto: 'Cerrar', accion: (cerrar) => cerrar() }]);
}

const ACCIONES_AVISOS = {
  'probar-canal': async (b) => {
    if (!window.confirm(`Enviar un aviso de PRUEBA por el canal "${b.dataset.nombre}"?\n\n` +
        'Se manda un mensaje real al destino. Si es el canal de guardia, avisa antes a quien ' +
        'lo reciba para que no lo confunda con una alarma.')) return;
    b.disabled = true;
    try {
      const r = await pide(`/api/notification-channels/${b.dataset.id}/test`, { cuerpo: {} });
      aviso(`Canal "${b.dataset.nombre}" verificado: el destino aceptó el aviso` +
            (r.providerCode ? ` (${r.providerCode})` : '') + '.');
      A.recarga();
    } catch (e) {
      // 429 es el freno del boton y no es un fallo del canal: se distingue,
      // porque si no, parece que el canal se ha roto entre dos pulsaciones.
      b.disabled = false;
      aviso(e.status === 429 ? e.message : `El canal no ha aceptado el aviso: ${e.message}`,
            e.status === 429 ? 'aviso' : 'error');
    }
  },
  'rastro-aviso': async (b) => { await panelRastro(b.dataset.evento); },
  'archivar-canal': async (b) => { if (!window.confirm(`Archivar el canal "${b.dataset.nombre}"? Los avisos pendientes de ese canal se cancelarán.`)) return;
    await pide(`/api/notification-channels/${b.dataset.id}/archive`, { cuerpo: {} }); aviso('Canal archivado.'); A.recarga(); },
  'archivar-politica': async (b) => { if (!window.confirm(`Archivar la política "${b.dataset.nombre}"? Sus pasos pendientes se cancelarán.`)) return;
    await pide(`/api/alert-policies/${b.dataset.id}/archive`, { cuerpo: {} }); aviso('Política archivada.'); A.recarga(); },
};

async function vistaProveedor(caja) {
  const d = await pide('/api/admin/tenants');
  caja.appendChild(titulo('Consola del proveedor',
    'Alta gestionada y estado de los pocos clientes operados por el operador de la plataforma.'));
  const filas = (d.tenants || []).map((t) => {
    const tr = el('tr');
    tr.appendChild(el('td', {}, [el('strong', { texto: t.name }),
      el('small', { clase: 'ayuda', texto: t.slug })]));
    tr.appendChild(el('td', {}, [etiqueta(t.status === 'active' ? 'activo' : 'suspendido',
      t.status === 'active' ? 'ok' : 'warn')]));
    tr.appendChild(el('td', { texto: t.deployment_profile === 'on_premise' ? 'On-premise' : 'Gestionado' }));
    tr.appendChild(el('td', { clase: 'num', texto: String(t.usuarios || 0) }));
    tr.appendChild(el('td', { clase: 'num', texto: String(t.credenciales || 0) }));
    const acc = el('td', { clase: 'acciones' });
    acc.appendChild(el('button', { clase: `btn-mini ${t.status === 'active' ? 'btn-cuidado' : ''}`,
      dataAccion: 'estado-cliente', dataSlug: t.slug, dataNombre: t.name,
      dataEstado: t.status === 'active' ? 'suspended' : 'active',
      texto: t.status === 'active' ? 'Suspender' : 'Reactivar' }));
    tr.appendChild(acc); return tr;
  });
  caja.appendChild(bloque('Clientes', [filas.length
    ? tabla(['Cliente','Estado','Despliegue','Personas','Credenciales',''], filas)
    : nota('Todavía no hay clientes.', 'info')]));

  const f = el('form', { clase: 'form form-ancho', id: 'form-cliente' });
  f.appendChild(campo({ nombre: 'name', etiqueta: 'Cliente', pista: 'Ajuntament de X' }));
  f.appendChild(campo({ nombre: 'slug', etiqueta: 'Slug', pista: 'ajuntament-x' }));
  f.appendChild(campo({ nombre: 'ownerEmail', etiqueta: 'Correo del propietario', tipo: 'email' }));
  f.appendChild(campo({ nombre: 'ownerName', etiqueta: 'Nombre del propietario (opcional)' }));
  f.appendChild(campo({ nombre: 'siteName', etiqueta: 'Primer emplazamiento', valor: 'Principal' }));
  f.appendChild(campo({ nombre: 'deploymentProfile', etiqueta: 'Perfil', tipo: 'select',
    valor: 'managed', opciones: [{ valor: 'managed', texto: 'Servicio gestionado' },
      { valor: 'on_premise', texto: 'On-premise mono-cliente' }] }));
  f.appendChild(el('button', { clase: 'btn', type: 'submit', texto: 'Crear cliente y owner' }));
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const r = await pide('/api/admin/tenants', { cuerpo: valores(f) });
      const contenido = [nota('Cliente, propietario y primer emplazamiento creados en una sola transacción.', 'info')];
      if (r.password) contenido.push(nota('La contraseña sólo se muestra esta vez.', 'aviso'),
        el('p', { texto: r.owner.email }), el('pre', { clase: 'secreto', texto: r.password }));
      else contenido.push(nota('El propietario ya tenía cuenta; conservará su contraseña.', 'info'));
      modal('Cliente creado', contenido,
        [{ texto: 'He guardado los datos', clase: 'btn', accion: (cerrar) => cerrar() }], !!r.password);
      await A.cargaCartera(); A.recarga();
    } catch (e) { aviso(e.message, 'error'); }
  });
  caja.appendChild(bloque('Alta gestionada', [f]));
}
const ACCIONES_PROVEEDOR = {
  'estado-cliente': async (b) => {
    const verbo = b.dataset.estado === 'suspended' ? 'suspender' : 'reactivar';
    if (!window.confirm(`¿${verbo} ${b.dataset.nombre}?`)) return;
    await pide(`/api/admin/tenants/${encodeURIComponent(b.dataset.slug)}/status`, {
      method: 'PATCH', cuerpo: { status: b.dataset.estado },
    });
    await A.cargaCartera();
    aviso(`Cliente ${verbo === 'suspender' ? 'suspendido' : 'reactivado'}.`);
    A.recarga();
  },
};

A.registra({ id: 'inicio', titulo: 'Inicio', necesita: 'inicio.ver', ambitoSitio: false,
  acciones: {}, async monta(caja) { await vistaInicio(caja); } });
A.registra({ id: 'avisos', titulo: 'Avisos', necesita: 'avisos.ver', ambitoSitio: false,
  acciones: ACCIONES_AVISOS, async monta(caja, ctx) { await vistaAvisos(caja, ctx); } });
A.registra({ id: 'usuarios', titulo: 'Personas', necesita: 'usuarios.ver', ambitoSitio: false,
  acciones: ACCIONES_USUARIOS, async monta(caja, ctx) { await vistaUsuarios(caja, ctx); } });
A.registra({ id: 'proveedor', titulo: 'Proveedor', soloStaff: true, ambitoSitio: false,
  acciones: ACCIONES_PROVEEDOR, async monta(caja) { await vistaProveedor(caja); } });
})();
