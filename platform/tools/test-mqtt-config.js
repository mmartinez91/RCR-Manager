'use strict';

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { validaConfiguracion } = require('../server/mqtt');

let fallos = 0;
function comprueba(nombre, condicion) {
  if (condicion) console.log('  ok   · %s', nombre);
  else { fallos++; console.error('  FALLO· %s', nombre); }
}

const base = {
  url: 'mqtt://broker.local:1883', user: 'router', pass: 'secreto',
  allowAnon: '0', nodeEnv: 'production', singleTenantAck: '1',
};

console.log('\n[mqtt] configuracion segura del puente legacy');
comprueba('autenticado y confirmado se acepta', validaConfiguracion(base).ok);
comprueba('sin confirmar que es de un solo tenant se rechaza',
          !validaConfiguracion({ ...base, singleTenantAck: '0' }).ok);
comprueba('anonimo en produccion se rechaza aunque se solicite',
          !validaConfiguracion({ ...base, user: '', pass: '', allowAnon: '1' }).ok);
comprueba('anonimo solo se acepta en desarrollo',
          validaConfiguracion({ ...base, user: '', pass: '', allowAnon: '1',
                                nodeEnv: 'development' }).ok);
comprueba('usuario sin contrasena no autentica',
          !validaConfiguracion({ ...base, pass: '' }).ok);
comprueba('credenciales embebidas validas se aceptan',
          validaConfiguracion({ ...base, url: 'mqtt://router:secreto@broker.local:1883',
                                user: '', pass: '' }).ok);
comprueba('una URL invalida se rechaza',
          !validaConfiguracion({ ...base, url: 'no-es-url' }).ok);

console.log('\n%s  %d fallos\n', fallos ? '✗ MQTT inseguro' : '✓ MQTT verificado', fallos);
process.exit(fallos ? 1 : 0);
