'use strict';
// =====================================================================
// Acceso al panel.
//
// La sesion esta atada a UN cliente. Si la cuenta tiene acceso a varios, el
// servidor no emite token: devuelve {needsTenant:true, tenants:[...]} y aqui
// se muestra el selector. Una sesion sin cliente no puede consultar nada, o
// sea que entregarla no serviria de nada.
// =====================================================================

const form = document.getElementById('login-form');
const errBox = document.getElementById('login-error');
const btn = document.getElementById('login-btn');
const tenantWrap = document.getElementById('tenant-wrap');
const tenantSel = document.getElementById('tenant');
const tenantTxt = document.getElementById('tenant-text');

function error(msg) {
  errBox.textContent = msg;
  errBox.hidden = false;
  btn.disabled = false;
}

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  errBox.hidden = true;
  btn.disabled = true;

  const cuerpo = {
    email: document.getElementById('email').value.trim(),
    password: document.getElementById('password').value,
  };
  // Solo se manda si el selector esta visible: en el caso normal (un unico
  // cliente) el servidor lo resuelve solo.
  if (!tenantWrap.hidden) {
    const escrito = tenantTxt.hidden ? '' : tenantTxt.value.trim();
    if (escrito) cuerpo.tenant = escrito;
    else if (tenantSel.value) cuerpo.tenant = tenantSel.value;
  }

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Error de acceso');

    if (data.needsTenant) {
      tenantSel.textContent = '';
      for (const t of data.tenants) {
        const o = document.createElement('option');
        o.value = t.slug;
        // textContent, no innerHTML: el nombre del cliente lo escribe el
        // proveedor, pero interpolar marcado aqui seria XSS en la pagina de
        // acceso, que es la peor de todas para tenerlo.
        o.textContent = `${t.name} (${t.role})`;
        tenantSel.appendChild(o);
      }
      tenantWrap.hidden = false;
      // Sin clientes en la lista solo puede ser personal del proveedor
      // entrando en uno del que no es miembro: entonces se escribe el slug.
      const sinLista = !data.tenants.length;
      tenantSel.hidden = sinLista;
      tenantTxt.hidden = !sinLista;
      btn.disabled = false;
      btn.textContent = 'Entrar en el cliente';
      if (sinLista) {
        error('Tu cuenta es de personal del proveedor y no tiene ningún cliente ' +
              'asignado: escribe el slug del cliente al que quieres entrar. ' +
              'Quedará registrado en la auditoría de la plataforma.');
      }
      return;
    }
    window.location.href = '/';
  } catch (err) {
    error(err.message);
  }
});
