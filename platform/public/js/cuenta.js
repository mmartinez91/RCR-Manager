'use strict';
// Mi cuenta: quién soy en este cliente y cambio de contraseña.
//
// Por qué existe: al invitar a una persona (POST /api/users) la plataforma
// entrega una contraseña de un solo uso «que esa persona puede cambiar al
// entrar»... y no había ninguna pantalla para cambiarla. La ruta
// POST /api/auth/password existía desde el principio y no la llamaba nadie:
// el único camino era pedirle al proveedor que la repusiera por consola.
//
// Lo que se muestra sale TAL CUAL de /api/auth/me (y, para quien administra
// personas, de /api/users). Lo que la API no da —el nombre visible de quien
// no administra, y la caducidad de la sesión— se dice que no está, no se
// estima: una ficha de identidad con un dato inventado es peor que sin él.
(() => {
const R = window.RCR;
const A = R.armazon;
const { el, pide, puede, aviso, modal, campo, tabla, bloque, nota, etiqueta,
        fmtFecha } = R;

const ROL = { owner: 'Propietario', admin: 'Administrador', operator: 'Operador',
  installer: 'Instalador', viewer: 'Solo lectura', support: 'Soporte' };

// El servidor exige 12 (MIN_PASS en server/tenants.js). El número está
// duplicado a propósito para poder decir la regla ANTES de escribir: si allí
// sube, aquí lo peor que pasa es que este texto quede corto, y el mensaje que
// se enseña ante un rechazo es el del servidor, no este.
const MIN = 12;

// Un 401 de esta ruta significa DOS cosas distintas y hay que separarlas: la
// contraseña actual no es correcta, o la sesión ya no vale. Estos son los
// mensajes que devuelve requireAuth (server/auth.js) cuando es lo segundo.
const SESION_MUERTA = ['no autenticado', 'sesion invalida o expirada',
  'sesion revocada', 'sesion sin cliente seleccionado'];

function titulo(texto, subtitulo) {
  return el('header', { clase: 'ops-titulo' }, [el('div', {}, [
    el('h1', { texto }), subtitulo ? el('p', { texto: subtitulo }) : null,
  ])]);
}

// ---------------------------------------------------------------------
// Quién soy
// ---------------------------------------------------------------------
function fichaIdentidad(yo, ficha) {
  const dl = el('dl', { clase: 'datos' });
  const dato = (k, v) => {
    dl.appendChild(el('dt', { texto: k }));
    dl.appendChild(typeof v === 'string' ? el('dd', { texto: v }) : el('dd', {}, [v]));
  };

  dato('Correo', yo.email);
  // display_name sólo lo devuelve GET /api/users, que exige rol admin. Para un
  // operador o un viewer no hay ruta que lo dé, así que se dice: es su propio
  // nombre y merece saber por qué no lo ve, en vez de un guion sin más.
  dato('Nombre visible', ficha
    ? (ficha.display_name || 'sin definir')
    : 'no disponible con tu rol');
  dato('Cliente activo', `${yo.tenant.name} (${yo.tenant.slug})`);
  dato('Tu rol aquí', el('span', {}, [
    el('span', { texto: ROL[yo.role] || yo.role }),
    yo.support ? etiqueta('acceso de soporte', 'warn') : null,
  ]));
  dato('Personal del proveedor', yo.staff ? 'Sí' : 'No');
  if (ficha && ficha.last_login_at) dato('Último acceso', fmtFecha(ficha.last_login_at));
  if (ficha && ficha.member_since) dato('Miembro desde', fmtFecha(ficha.member_since));

  // Los demás clientes son dato de /api/auth/me, no una consulta cruzada: son
  // las membresías de esta identidad y ya salen en el selector de cliente.
  const otros = (yo.tenants || []).filter((t) => t.slug !== yo.tenant.slug);
  dato('Otros clientes con acceso', otros.length
    ? otros.map((t) => `${t.name} (${ROL[t.role] || t.role})`).join(' · ')
    : 'ninguno');

  const hijos = [dl];
  if (yo.support) {
    hijos.push(nota('Estás dentro de este cliente como personal del proveedor, sin ' +
      'membresía: cada petición que haces queda registrada en la auditoría de la ' +
      'plataforma.', 'aviso'));
  }
  // La cookie de sesión es httpOnly (bien: un XSS no se la lleva) y
  // /api/auth/me no devuelve la caducidad, así que el panel NO puede saberla.
  // Se dice en vez de calcular una hora de mentira a partir de un TTL supuesto.
  hijos.push(nota('El panel no puede mostrar cuándo caduca esta sesión: la cookie es ' +
    'httpOnly y /api/auth/me no devuelve la caducidad. Cuando caduque, cualquier ' +
    'pantalla te llevará sola al acceso.', 'info'));
  return bloque('Quién soy', hijos);
}

// ---------------------------------------------------------------------
// Cambio de contraseña
// ---------------------------------------------------------------------
function campoClave(nombre, etiqueta, ayuda, autocompletar) {
  const c = campo({ nombre, etiqueta, tipo: 'password', ayuda });
  const input = c.querySelector('input');
  // Sin autocomplete, el gestor de contraseñas del navegador no ofrece guardar
  // la nueva y quien acaba de cambiarla se queda sin ella apuntada.
  input.setAttribute('autocomplete', autocompletar);
  // Ni required ni minlength: la validación nativa se adelanta con un mensaje
  // en el idioma del navegador y se come los textos de esta pantalla.
  return c;
}

// A PROPÓSITO no se usa pide(): es la única llamada del panel donde un 401 no
// significa que la sesión haya muerto —la ruta contesta 401 cuando la
// contraseña actual no es correcta— y pide() manda al login en cuanto ve uno.
// Con pide(), teclear mal la contraseña actual echaba al usuario del panel.
async function envia(cuerpo) {
  const res = await fetch('/api/auth/password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cuerpo),
  });
  let d = null;
  try { d = await res.json(); } catch { /* sin cuerpo */ }
  return { ok: res.ok, status: res.status, error: (d && d.error) || '' };
}

// Los mensajes del servidor son correctos pero llegan sin acentos y suenan a
// backend. Se traducen los que la ruta devuelve DE VERDAD (server/auth.js,
// POST /password) y para cualquier otro se enseña el del servidor tal cual:
// mejor su texto que un «error inesperado» que no dice qué arreglar.
function mensaje(r) {
  if (r.status === 401) return 'La contraseña actual no es correcta.';
  if (r.status === 400) {
    if (r.error.includes('caracteres')) {
      return `La contraseña nueva es demasiado corta: necesita al menos ${MIN} caracteres.`;
    }
    if (r.error.includes('la misma')) {
      return 'La contraseña nueva tiene que ser distinta de la actual.';
    }
    if (r.error.includes('faltan')) return 'Escribe la contraseña actual y la nueva.';
  }
  if (r.status === 503) {
    return 'No se ha podido verificar tu sesión. Vuelve a intentarlo en unos segundos.';
  }
  return r.error || `No se ha podido cambiar la contraseña (error ${r.status}).`;
}

function alLogin() { window.location.href = '/login.html'; }

function formulario(yo) {
  const f = el('form', { clase: 'form', id: 'form-password' });
  f.appendChild(campoClave('actual', 'Contraseña actual',
    'Si no la recuerdas no hay recuperación automática: tendrá que reponerla el proveedor.',
    'current-password'));
  f.appendChild(campoClave('nueva', 'Contraseña nueva',
    `Al menos ${MIN} caracteres y distinta de la actual.`, 'new-password'));
  f.appendChild(campoClave('repite', 'Repite la contraseña nueva',
    'Se comprueba aquí, en el navegador: al servidor sólo se le manda una vez.',
    'new-password'));
  const btn = el('button', { type: 'submit', clase: 'btn',
    texto: 'Cambiar la contraseña' });
  f.appendChild(btn);

  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    // NO se usa valores(): recorta los extremos, y una contraseña escrita con
    // un espacio al final se guardaría distinta de la que luego se teclea en
    // el login (que no recorta nada). Aquí el valor va literal.
    const actual = f.elements.actual.value;
    const nueva = f.elements.nueva.value;
    const repite = f.elements.repite.value;

    if (!actual || !nueva) return aviso('Escribe la contraseña actual y la nueva.', 'error');
    if (nueva !== repite) {
      return aviso('La contraseña nueva y su repetición no coinciden.', 'error');
    }
    if (nueva.length < MIN) {
      return aviso(`La contraseña nueva necesita al menos ${MIN} caracteres.`, 'error');
    }
    if (nueva === actual) {
      return aviso('La contraseña nueva tiene que ser distinta de la actual.', 'error');
    }
    // El aviso va ANTES, no como sorpresa después: el cambio revoca todas las
    // sesiones (cambiarPassword sube token_version) y esta pantalla muere con
    // ellas. Quien esté a mitad de una guardia debe poder decir «ahora no».
    if (!window.confirm('Al cambiar la contraseña se cerrarán TODAS tus sesiones, ' +
        'incluida esta, y volverás a la pantalla de acceso. ¿Continuar?')) return;

    btn.disabled = true;
    try {
      const r = await envia({ current: actual, next: nueva });
      if (r.ok) return exito(yo);
      if (r.status === 401 && SESION_MUERTA.includes(r.error)) {
        // Sesión caducada o revocada mientras rellenaba el formulario: no es un
        // fallo de la contraseña y no hay nada que reintentar aquí.
        aviso('Tu sesión ya no es válida: entra otra vez y repite el cambio.', 'error');
        return alLogin();
      }
      aviso(mensaje(r), 'error');
      if (r.status === 401) {
        f.elements.actual.value = '';
        f.elements.actual.focus();
      }
    } catch (e) {
      aviso('No se ha podido contactar con el servidor: ' + e.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  return f;
}

// El servidor ya ha subido token_version y borrado la cookie: esta sesión está
// muerta. No se llama a A.recarga() —cualquier fetch daría 401— y se lleva al
// acceso. El reloj de 5 s del armazón llegaría al mismo sitio por su cuenta
// (pide() manda al login ante un 401), así que el panel no se queda roto ni
// aunque nadie pulse el botón; el diálogo sólo adelanta el mismo destino
// habiendo explicado por qué.
function exito(yo) {
  modal('Contraseña cambiada', [
    nota('Se han cerrado todas tus sesiones, incluida esta.', 'aviso'),
    el('p', { texto: `Vuelve a entrar como ${yo.email} con la contraseña nueva.` }),
  ], [{ texto: 'Ir al acceso', clase: 'btn', accion: alLogin }], true);
}

async function vistaCuenta(caja) {
  const yo = await pide('/api/auth/me');

  // El nombre visible y el último acceso sólo salen por /api/users, que exige
  // admin. Se pide sólo si el rol da, y si falla se calla: es un adorno de esta
  // pantalla, no su motivo, y un 403 no debe dejarla sin cambio de contraseña.
  let ficha = null;
  if (puede(yo.role, 'usuarios.ver')) {
    try {
      const d = await pide('/api/users');
      ficha = (d.users || []).find((u) => u.id === d.you) || null;
    } catch { ficha = null; }
  }

  caja.appendChild(titulo('Mi cuenta',
    'Tu identidad en este cliente y la contraseña con la que entras al panel.'));
  caja.appendChild(fichaIdentidad(yo, ficha));
  caja.appendChild(bloque('Cambiar la contraseña', [
    // No se puede SABER si sigue usando la de la invitación: users no guarda
    // ni un «debe cambiarla» ni cuándo se cambió, y last_login_at se acaba de
    // pisar al entrar. Se dice eso mismo en vez de fingir una detección.
    nota('La invitación entrega una contraseña de un solo uso y la plataforma no ' +
      'registra si la has cambiado, así que nadie te lo va a recordar: si sigues ' +
      'usando la que te entregaron, cámbiala ahora.', 'aviso'),
    formulario(yo),
  ]));
}

A.registra({ id: 'cuenta', titulo: 'Mi cuenta', necesita: 'cuenta.ver',
  ambitoSitio: false, acciones: {},
  async monta(caja) { await vistaCuenta(caja); } });
})();
