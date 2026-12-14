package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.core.Hello
import io.github.mmartinez91.rcr.core.FixSource
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.ui.components.PreviewsUi
import io.github.mmartinez91.rcr.core.MeshInfo
import io.github.mmartinez91.rcr.core.Site
import io.github.mmartinez91.rcr.core.Status
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.CollapsibleCard
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.HeroCard
import io.github.mmartinez91.rcr.ui.components.MetricRow
import io.github.mmartinez91.rcr.ui.components.MetricSize
import io.github.mmartinez91.rcr.ui.components.MetricTile
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp

/**
 * La pestana que se abre veinte veces por poste.
 *
 * ORDEN DEL REDISENO, y el porque de cada bloque:
 *
 *   1. HeroCard con la identidad y TRES metricas grandes (bateria, vecinos,
 *      aire restante). Son las tres que deciden si hay que subir a la torre:
 *      el resto se lee cuando algo va mal. Antes habia que recorrer cuatro
 *      tarjetas de filas identicas para encontrarlas.
 *   2. Los avisos, JUSTO DEBAJO y antes de los datos. Modo seguro, cuelgues,
 *      sin posicion y camara sin camaras eran cuatro filas indistinguibles
 *      del resto; ahora son NoticeCard con banda, icono y palabra, que es lo
 *      unico que sobrevive al sol.
 *   3. El detalle, en tarjetas. Y la derivacion de la clave PLEGADA: se
 *      consulta una vez de cada veinte.
 *
 * La identidad se pinta desde `hello` cuando `status` aun no ha llegado. El
 * hello siempre trae id, rol, nombre y firmware, asi que la cabecera nunca
 * dice "sin datos": lo que falta son las metricas, y esas se marcan con un
 * guion.
 */
@Composable
internal fun StatusTab(
    status: Status?,
    site: Site?,
    mesh: MeshInfo?,
    transport: String,
    hello: Hello,
    busy: String?,
    // SIN AppViewModel: es un AndroidViewModel cuyo init abre el almacen en
    // disco y el escaner BLE, asi que un @Preview no puede construirlo y esta
    // pestana no se podia ver sin un nodo real delante. De el solo se usaban
    // estas dos cosas. Ver las previsualizaciones al final del fichero.
    onRefresh: () -> Unit,
    onDisconnect: () -> Unit,
) {
    val sinBateria = status != null && status.noBattery
    val bateriaGrave = status != null && !sinBateria && status.batteryPct < 25
    val sinVecinos = status != null && status.neighbors == 0
    val sinAire = status != null && status.dutyRemainingS == 0
    // Rol camara sin ninguna camara configurada: repite trafico y no avisara
    // de ningun fuego. `cameras` vale -1 cuando el firmware no lo manda, y
    // entonces no se afirma nada.
    val camaraSinCamaras = status != null && status.role.code == 0 && status.cameras == 0

    // roleName es texto libre del firmware y su valor por defecto es "": sin
    // este ifEmpty el titulo de un nodo 7 quedaba "-7", y justo la rama de
    // respaldo (hello.role.short) nunca falla. Con menos datos salia mejor
    // que con mas.
    val titulo = status?.let { "${it.roleName.ifEmpty { it.role.short }}-${it.id}" }
        ?: "${hello.role.short}-${hello.id}"
    // El nombre local solo si dice algo: casi siempre coincide con el titulo
    // (CAM-1 / CAM-1) y salia repetido.
    val nombre = (status?.name ?: hello.name).takeIf { it.isNotEmpty() && it != titulo }

    ScreenList(hasFab = false) {
        item {
            // Sin overline: el transporte ya va en la cabecera de la ficha
            // ("Bluetooth · RCR-CAM-1") y salia dos veces seguidas.
            HeroCard(
                title = titulo,
                subtitle = nombre,
                severity = when {
                    status == null -> Severity.NEUTRAL
                    status.safeMode || bateriaGrave || sinVecinos -> Severity.DANGER
                    else -> Severity.OK
                },
            ) {
                MetricRow {
                    MetricTile(
                        value = when {
                            status == null -> "-"
                            sinBateria -> "USB"
                            else -> status.batteryPct.toString()
                        },
                        unit = if (sinBateria) null else "%",
                        // La palabra lleva el estado, no solo el color: con la
                        // pantalla lavada por el sol queda la etiqueta.
                        label = when {
                            sinBateria -> "Sin batería"
                            bateriaGrave -> "Batería baja"
                            else -> "Batería"
                        },
                        severity = if (bateriaGrave) Severity.DANGER else Severity.NEUTRAL,
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        value = status?.neighbors?.toString() ?: "-",
                        label = if (sinVecinos) "Sin vecinos" else "Vecinos",
                        severity = if (sinVecinos) Severity.DANGER else Severity.NEUTRAL,
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        value = status?.dutyRemainingS?.toString() ?: "-",
                        unit = "s",
                        label = if (sinAire) "Sin aire" else "Aire",
                        severity = if (sinAire) Severity.WARN else Severity.NEUTRAL,
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        // -------------------------------------------------------------------
        // Avisos: lo que hay que HACER, antes que lo que hay que leer.
        // -------------------------------------------------------------------
        if (status != null && status.safeMode) {
            item {
                NoticeCard(
                    title = "Modo seguro",
                    body = "El nodo ha arrancado sin WiFi ni ISAPI. No hablara con las " +
                        "cámaras IP ni aceptara configuración por red: solo por BLE.",
                    severity = Severity.DANGER,
                )
            }
        }
        if (status != null && status.crashStreak > 0) {
            item {
                NoticeCard(
                    title = "Se ha colgado ${status.crashStreak} " +
                        if (status.crashStreak == 1) "vez seguida" else "veces seguidas",
                    body = "Último reinicio: ${resetReasonName(status.resetReason)}. " +
                        "Si la cuenta sigue subiendo, el nodo no está prestando servicio " +
                        "aunque responda aquí.",
                    severity = Severity.DANGER,
                )
            }
        }
        if (camaraSinCamaras) {
            item {
                NoticeCard(
                    title = "Cámara sin cámaras",
                    body = "Este nodo es de rol cámara pero no tiene ninguna configurada: " +
                        "repite trafico y no avisara de ningún fuego. Se configuran en la " +
                        "pestana Cámaras.",
                    severity = Severity.DANGER,
                )
            }
        }
        if (site != null && !site.hasFix) {
            item {
                NoticeCard(
                    title = "Sin posición",
                    body = "Este nodo no sabe dónde está. Si es un nodo cámara, la " +
                        "plataforma no puede estimar la posición del fuego que vea: la " +
                        "alerta llegaria sin coordenadas. Se toma en la pestana Posición.",
                    severity = Severity.WARN,
                )
            }
        }

        // -------------------------------------------------------------------
        // El detalle
        // -------------------------------------------------------------------
        item {
            SectionCard(title = "Identidad") {
                if (status == null) {
                    DataRow(label = "Firmware", value = hello.fw)
                    // OJO: hello.proto es la version del ENLACE DE CONFIGURACION,
                    // no la de las tramas RCR de la malla. El contrato las da
                    // distintas en el mismo objeto (config-link.md 5.1:
                    // "proto": 1, "rcrVersion": 2). Etiquetarlas igual hacia que
                    // la fila dijera v1 un segundo y v2 al siguiente, y el v1
                    // era falso: es la cifra con la que se decide si un nodo
                    // viejo puede seguir en la malla.
                    DataRow(label = "Protocolo del enlace", value = "v${hello.proto}")
                    Text(
                        "Leyendo el estado del nodo...",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    DataRow(
                        label = "Nodo",
                        value = "${status.roleName.ifEmpty { status.role.short }}-${status.id}",
                        mono = true,
                    )
                    DataRow(label = "Firmware", value = status.fw)
                    DataRow(label = "Protocolo RCR", value = "v${status.rcrVersion}")
                    // La red de malla, porque de su clave se deriva el codigo
                    // de emparejamiento: si un nodo se queda en la red vieja,
                    // aqui se ve.
                    //
                    // Sale de STATUS y no del hello: el firmware no manda netId
                    // en el hello (solo proto, id, role, name, fw, chal, authed,
                    // init, mac y needs), asi que leerlo de ahi daba siempre
                    // vacio y la tarjeta no aparecia nunca.
                    if (status.netId.isNotEmpty()) {
                        DataRow(
                            label = "Red de malla",
                            value = if (status.netName.isNotEmpty()) {
                                "${status.netName}  (${status.netId})"
                            } else {
                                status.netId
                            },
                            mono = true,
                        )
                    }
                }
            }
        }

        item {
            SectionCard(title = "Salud") {
                if (status == null) {
                    Text(
                        "Sin datos todavía.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    DataRow(
                        label = "Batería",
                        value = if (sinBateria) {
                            "sin batería · alimentación externa"
                        } else {
                            "${status.batteryPct}%  (${status.batteryMv} mV)"
                        },
                        severity = if (bateriaGrave) Severity.DANGER else Severity.OK,
                    )
                    DataRow(label = "En pie", value = formatUptime(status.uptimeMin))
                    DataRow(label = "Arranques", value = "${status.bootCount}")
                    DataRow(
                        label = "Último reinicio",
                        value = resetReasonName(status.resetReason),
                        severity = if (resetIsFault(status.resetReason)) {
                            Severity.WARN
                        } else {
                            Severity.NEUTRAL
                        },
                    )
                    DataRow(label = "RAM libre", value = "${status.heapFreeKb} KB")
                }
            }
        }

        item {
            SectionCard(
                title = "Radio y aire",
                subtitle = "El presupuesto de duty cycle es legal, no una preferencia. " +
                    "A cero, el nodo solo emite emergencias: deja de mandar salud.",
            ) {
                if (status == null) {
                    Text(
                        "Sin datos todavía.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    DataRow(
                        label = "Vecinos",
                        value = "${status.neighbors}",
                        severity = if (sinVecinos) Severity.DANGER else Severity.OK,
                    )
                    DataRow(label = "Último RSSI", value = "${status.lastRssiDbm} dBm")
                    DataRow(label = "Tramas validas recibidas", value = "${status.rxValid}")
                    DataRow(label = "Emitidas", value = "${status.txCount}")
                    DataRow(
                        label = "Aire usado",
                        value = "%.1f %%".format(status.dutyPermille / 10.0),
                    )
                    DataRow(
                        label = "Aire restante",
                        value = "${status.dutyRemainingS} s",
                        severity = if (sinAire) Severity.WARN else Severity.OK,
                    )
                    DataRow(label = "Cola de salida", value = "${status.queueDepth}")
                }
            }
        }

        if (status != null && status.role.code == 0) {
            item {
                SectionCard(title = "Cámaras") {
                    if (status.cameras >= 0) {
                        DataRow(
                            label = "Configuradas",
                            value = if (status.cameras == 0) "ninguna" else "${status.cameras}",
                            severity = if (camaraSinCamaras) Severity.DANGER else Severity.OK,
                        )
                    }
                    DataRow(
                        label = "Conectadas ahora",
                        value = maskToText(status.camOnlineMask),
                    )
                    DataRow(
                        label = "En alarma",
                        value = maskToText(status.camAlarmOrRelayMask()),
                        severity = if (status.camAlarmOrRelayMask() != 0) {
                            Severity.DANGER
                        } else {
                            Severity.NEUTRAL
                        },
                    )
                }
            }
        }

        if (mesh != null) {
            item {
                // PLEGADA: la derivacion de la clave se mira una vez de cada
                // veinte, cuando un nodo no entra en la red. El nombre y la
                // huella van en el subtitulo para no tener que abrirla.
                CollapsibleCard(
                    title = "Red de malla",
                    subtitle = mesh.netName.ifEmpty { "(sin nombre)" } +
                        "  \u00b7  " + mesh.netId.ifEmpty { "?" },
                ) {
                    DataRow(label = "Nombre", value = mesh.netName.ifEmpty { "(sin nombre)" })
                    DataRow(label = "Huella", value = mesh.netId.ifEmpty { "?" }, mono = true)
                    DataRow(
                        label = "Clave",
                        value = if (mesh.customKey) "propia, guardada en el nodo" else "sin clave",
                        severity = if (mesh.customKey) Severity.OK else Severity.WARN,
                        supporting = "De esta clave se deriva el código de emparejamiento. " +
                            "Si un nodo se queda en la red vieja, su huella no coincide " +
                            "con la de los demas.",
                    )
                    if (mesh.kdf.isNotEmpty()) {
                        DataRow(
                            label = "Derivacion",
                            value = "${mesh.kdf}, ${mesh.kdfIters} iteraciones",
                        )
                        DataRow(label = "Sal", value = mesh.kdfSalt, mono = true)
                    }
                }
            }
        }

        item {
            // FilledTonalButton (ActionButton SUPPORT) y no OutlinedButton: el
            // contorno esta reservado a lo destructivo, y al sol un borde de
            // 1 dp desaparece antes que un relleno.
            // Row y no MetricRow: MetricRow es la fila de METRICAS, y usarla
            // para dos botones hace que su nombre mienta al siguiente que lea
            // esto. Es una Row con el mismo hueco.
            Row(horizontalArrangement = Arrangement.spacedBy(Sp.s)) {
                ActionButton(
                    text = "Releer",
                    enabled = busy == null,
                    modifier = Modifier.weight(1f),
                    onClick = onRefresh,
                )
                ActionButton(
                    text = "Desconectar",
                    enabled = busy == null,
                    modifier = Modifier.weight(1f),
                    onClick = onDisconnect,
                )
            }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}

internal fun Status.camAlarmOrRelayMask(): Int = alarmMask or camRelayMask

internal fun maskToText(mask: Int): String {
    if (mask == 0) return "ninguna"
    return (1..4).filter { (mask shr (it - 1)) and 1 == 1 }.joinToString(", ")
}

internal fun formatUptime(minutes: Int): String = when {
    minutes < 60 -> "$minutes min"
    minutes < 60 * 48 -> "${minutes / 60} h ${minutes % 60} min"
    else -> "${minutes / 1440} d ${(minutes % 1440) / 60} h"
}

/**
 * Si el codigo de reinicio delata una averia.
 *
 * ANTES SE DEDUCIA DEL TEXTO: `resetReasonName(code).contains("(")`. Fallaba por
 * defecto en dos clases de codigo, y fallar por defecto aqui significa que la
 * fila sale en gris y el tecnico baja de la torre:
 *   · el 6 (watchdog de reloj) es una averia y su texto NO lleva parentesis;
 *   · cualquier codigo fuera de la tabla cae en "codigo N", tampoco lleva
 *     parentesis, y ahi entra tambien el 0 (ESP_RST_UNKNOWN).
 * Se decide sobre el numero: sanos los tres conocidos, sospechoso todo lo demas.
 */
internal fun resetIsFault(code: Int): Boolean = code !in setOf(1, 3, 5)

/** esp_reset_reason() de ESP-IDF. Los que delatan una averia van marcados. */
internal fun resetReasonName(code: Int): String = when (code) {
    1 -> "encendido"
    3 -> "software"
    4 -> "watchdog (COLGADO)"
    5 -> "sueno profundo"
    6 -> "watchdog de reloj"
    7 -> "watchdog de tarea (COLGADO)"
    8 -> "watchdog interno (COLGADO)"
    9 -> "brownout (ALIMENTACION)"
    12 -> "panic (COLGADO)"
    else -> "código $code"
}

// ---------------------------------------------------------------------------
// Posicion
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Previsualizaciones
// ---------------------------------------------------------------------------
//
// Esta pestana es la que mas se abre en campo y la que NO se puede probar en
// un emulador: hace falta un nodo real emparejado. Aqui se ve entera, con los
// datos puestos a mano, en claro, en oscuro y con el texto al 130 %.
//
// Los dos casos que hay son los dos que importan: el poste sano y el poste
// roto de todas las maneras a la vez (modo seguro, colgandose, camara sin
// camaras y sin posicion), que es donde se comprueba que los avisos caben,
// se ordenan bien y no se comen la pantalla.

private val HELLO_DEMO = Hello(
    proto = 1,
    id = 7,
    role = Role.CAMERA,
    name = "Turo de l'Home",
    fw = "v2-2026.08",
    challenge = ByteArray(8),
)

@PreviewsUi
@Composable
private fun StatusTabSano() {
    RcrTheme {
        StatusTab(
            status = Status(
                id = 7, role = Role.CAMERA, roleName = "CAM", name = "Turo de l'Home",
                fw = "v2-2026.08", rcrVersion = 2, uptimeMin = 4321, bootCount = 12,
                resetReason = 1, batteryPct = 84, batteryMv = 4020, dutyPermille = 31,
                dutyRemainingS = 612, neighbors = 4, rxValid = 1840, txCount = 902,
                lastRssiDbm = -71, heapFreeKb = 142, cameras = 2, camOnlineMask = 3,
                netId = "B98D", netName = "Sierra-Norte",
            ),
            site = Site(lat = 41.7712, lon = 2.4498, altM = 1706, fixSource = FixSource.AVERAGED),
            mesh = MeshInfo(
                netName = "Sierra-Norte", netId = "B98D", customKey = true,
                kdf = "PBKDF2-HMAC-SHA256", kdfIters = 10000, kdfSalt = "RCR-MESH:Sierra-Norte",
            ),
            transport = "Bluetooth \u00b7 -62 dBm",
            hello = HELLO_DEMO,
            busy = null,
            onRefresh = {},
            onDisconnect = {},
        )
    }
}

@PreviewsUi
@Composable
private fun StatusTabRoto() {
    RcrTheme {
        StatusTab(
            status = Status(
                id = 7, role = Role.CAMERA, roleName = "CAM", name = "",
                fw = "v2-2026.08", rcrVersion = 2, uptimeMin = 3, bootCount = 219,
                // 7 = watchdog de tarea: el caso que la heuristica del
                // parentesis SI cogia. El 6 es el que se le escapaba.
                resetReason = 7, crashStreak = 5, safeMode = true,
                batteryPct = 18, batteryMv = 3410, dutyPermille = 1000,
                dutyRemainingS = 0, neighbors = 0, rxValid = 0, txCount = 4,
                lastRssiDbm = -118, heapFreeKb = 11, cameras = 0, alarmMask = 2,
                netId = "B98D", netName = "Sierra-Norte",
            ),
            site = Site(),
            mesh = MeshInfo(netName = "Sierra-Norte", netId = "B98D", customKey = false),
            transport = "Bluetooth \u00b7 -104 dBm",
            hello = HELLO_DEMO,
            busy = null,
            onRefresh = {},
            onDisconnect = {},
        )
    }
}
