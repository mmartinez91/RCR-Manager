'use strict';
// =====================================================================
// Estimacion de la posicion del foco a partir del pixel termico.
//
// Modelo: tierra esferica + terreno plano a ground_alt_m. La camara esta
// calibrada con azimuth (rumbo del centro de imagen), tilt (depresion del
// centro bajo el horizonte) y FOV horizontal/vertical.
//
//   bearing   = azimuth + (pixelX - centroX) * (fovH / resX)
//   depresion = tilt    + (pixelY - centroY) * (fovV / resY)
//   distancia = altura_camara_sobre_terreno / tan(depresion)
// (pixelY crece hacia ABAJO: cuanto mas abajo en la imagen, mas abajo
//  mira la camara y mas cerca cae el punto en el suelo)
//
// Limitacion conocida (ver docs/protocolo): con orografia real el rayo
// puede intersectar una ladera antes. La incertidumbre devuelta incluye
// un termino fijo del 8% de la distancia por este motivo. En produccion
// habria que cruzar el rayo con un DEM/MDT.
// =====================================================================

const R_EARTH_M = 6371000;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

// Punto destino desde (lat,lon) siguiendo un rumbo y una distancia (haversine)
function destinationPoint(lat, lon, bearingDeg, distM) {
  const d = distM / R_EARTH_M;
  const b = toRad(bearingDeg);
  const p1 = toRad(lat);
  const l1 = toRad(lon);
  const p2 = Math.asin(
    Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b)
  );
  const l2 =
    l1 +
    Math.atan2(
      Math.sin(b) * Math.sin(d) * Math.cos(p1),
      Math.cos(d) - Math.sin(p1) * Math.sin(p2)
    );
  return { lat: toDeg(p2), lon: ((toDeg(l2) + 540) % 360) - 180 };
}

/**
 * Estima la posicion del foco.
 * @param cam   fila de cameras (azimuth_deg, tilt_deg, fov_h_deg, fov_v_deg, res_x, res_y, ground_alt_m)
 * @param node  fila de nodes (lat, lon, alt_m, tower_m)
 * @param pixelX pixel caliente (0..res_x-1), crece a la derecha
 * @param pixelY pixel caliente (0..res_y-1), crece hacia ABAJO
 * @returns {lat, lon, bearing, distanceM, uncertaintyM, horizon}
 */
function estimateFirePosition(cam, node, pixelX, pixelY) {
  const anglePerPxH = cam.fov_h_deg / cam.res_x;
  const anglePerPxV = cam.fov_v_deg / cam.res_y;

  const bearing =
    (((cam.azimuth_deg + (pixelX - (cam.res_x - 1) / 2) * anglePerPxH) % 360) + 360) % 360;
  // pixelY crece hacia abajo: por debajo del centro => mayor depresion
  const depression = cam.tilt_deg + (pixelY - (cam.res_y - 1) / 2) * anglePerPxV;

  const groundAlt = cam.ground_alt_m != null ? cam.ground_alt_m : node.alt_m;
  const heightM = node.alt_m + node.tower_m - groundAlt;

  // Sin depresion suficiente el rayo no corta el suelo: foco en/sobre el horizonte
  if (depression <= 0.2 || heightM <= 0) {
    return { lat: null, lon: null, bearing, distanceM: null, uncertaintyM: null, horizon: true };
  }

  const distanceM = heightM / Math.tan(toRad(depression));
  const p = destinationPoint(node.lat, node.lon, bearing, distanceM);

  // Incertidumbre: error angular de +-1 px a esa distancia + 8% por el
  // modelo de terreno plano, con un suelo de 15 m.
  const crossErr = distanceM * Math.tan(toRad(anglePerPxH));
  const uncertaintyM = Math.max(15, crossErr + distanceM * 0.08);

  return { lat: p.lat, lon: p.lon, bearing, distanceM, uncertaintyM, horizon: false };
}

/**
 * Estimacion cuando NO hay pixel real (alarma nacida del contacto seco).
 * Se usa el centro de la imagen, es decir el eje optico de la camara, y la
 * incertidumbre lateral se abre a +-FOV/2: el fuego esta en algun sitio
 * dentro del cono que ve esa camara, no necesariamente en su eje.
 */
function estimateFromOpticalAxis(cam, node) {
  const est = estimateFirePosition(cam, node, (cam.res_x - 1) / 2, (cam.res_y - 1) / 2);
  if (est.distanceM != null) {
    const halfFovM = est.distanceM * Math.tan(toRad(cam.fov_h_deg / 2));
    est.uncertaintyM = Math.max(est.uncertaintyM || 0, halfFovM);
    est.opticalAxisOnly = true;
  }
  return est;
}

module.exports = { estimateFirePosition, estimateFromOpticalAxis, destinationPoint };
