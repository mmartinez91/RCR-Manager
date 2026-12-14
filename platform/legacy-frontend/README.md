# Front-end anterior al armazón único — solo referencia

Aquí están las dos páginas sueltas (`index.html` el mapa, `gestion.html` la
gestión) y `dashboard.js`, sustituidos por `views/app.html` + `armazon.js` +
`mapa.js` + las secciones de `gestion.js`.

Se retiran y no se cargan desde ninguna parte. Dos motivos para conservarlos
un tiempo:

1. `dashboard.js` contiene el render viejo del mapa (clearLayers cada 5 s),
   que es la referencia de QUÉ se corrigió: el popup con el botón de acusar
   recibo se cerraba en la cara del operador en cada refresco.
2. Si el armazón nuevo enseña una regresión en campo, esto permite comparar
   comportamiento exacto sin ir a buscar en el historial.

Cuando el armazón lleve unas semanas en uso real, este directorio se borra.
