package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.LocationOff
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import io.github.mmartinez91.rcr.core.FixSource
import io.github.mmartinez91.rcr.core.Site
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.MetricRow
import io.github.mmartinez91.rcr.ui.components.MetricSize
import io.github.mmartinez91.rcr.ui.components.MetricTile
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.util.GpsFix
import io.github.mmartinez91.rcr.util.GpsReader
import io.github.mmartinez91.rcr.vm.AppViewModel

/**
 * La pestana en la que se esta de pie al lado del poste esperando al GPS.
 *
 * LO QUE CAMBIA EN EL REDISENO. Las tres cifras que se miran mientras se
 * espera —cuantas muestras llevo, que precision y cuanto se dispersan— eran
 * tres filas de texto identicas al resto. Ahora son MetricTile: se leen de
 * ojeada, con el movil en una mano y sin agacharse.
 *
 * Y la dispersion manda sobre la precision declarada: un movil puede jurar
 * 4 m mientras sus lecturas se separan 40. Por eso las dos van juntas y con
 * su propia severidad; la palabra "agrupadas"/"dispersas" esta en la
 * etiqueta, no solo en el color.
 */
@Composable
internal fun PositionTab(site: Site?, vm: AppViewModel, hasLocationPermission: Boolean) {
    val current = site ?: Site()
    val context = LocalContext.current
    val gps = remember { GpsReader(context) }

    var lat by remember(current) { mutableStateOf(fmt7(current.lat)) }
    var lon by remember(current) { mutableStateOf(fmt7(current.lon)) }
    var alt by remember(current) { mutableStateOf(current.altM.toString()) }
    var tower by remember(current) { mutableStateOf(fmt2(current.towerM)) }
    var name by remember(current) { mutableStateOf(current.name) }
    var notes by remember(current) { mutableStateOf(current.notes) }

    var reading by remember { mutableStateOf(false) }
    val samples = remember { mutableStateListOf<GpsFix>() }

    if (reading) {
        LaunchedEffect(Unit) {
            // Solo lo que el lector puede lanzar de verdad. Capturar Exception
            // se tragaria tambien la cancelacion de la corrutina al salir de
            // la pantalla, que no es un error.
            try {
                gps.stream().collect { fix -> samples.add(fix) }
            } catch (e: IllegalStateException) {
                reading = false
            } catch (e: SecurityException) {
                reading = false
            }
        }
    }

    val averaged = GpsReader.average(samples.toList())
    val spread = GpsReader.spreadM(samples.toList())
    val precisionBuena = averaged != null && averaged.accM <= 10
    val agrupadas = averaged != null && spread <= 15

    ScreenList(hasFab = false) {
        if (!current.hasFix) {
            item {
                NoticeCard(
                    title = "Sin posición",
                    body = "(0,0) no es un punto del mapa: es la marca de que nadie la ha " +
                        "escrito todavía. Hasta que se fije, la plataforma no puede situar " +
                        "un fuego visto desde este poste.",
                    severity = Severity.WARN,
                    icon = Icons.Filled.LocationOff,
                )
            }
        }

        if (current.hasFix) {
            item {
                SectionCard(
                    title = "Posición guardada en el nodo",
                    subtitle = "Es la que usa la plataforma para calcular dónde está el fuego.",
                ) {
                    DataRow(label = "Coordenadas", value = current.pretty(), mono = true)
                    DataRow(
                        label = "Origen",
                        value = current.fixSource.label,
                        // Una posicion escrita a mano no es un error, pero la
                        // plataforma se fia menos de ella: decirlo aqui evita
                        // tener que ir a buscarlo al panel.
                        severity = if (current.fixSource == FixSource.MANUAL) {
                            Severity.WARN
                        } else {
                            Severity.OK
                        },
                    )
                    DataRow(label = "Precisión declarada", value = "${current.hAccM} m")
                    DataRow(label = "Altitud", value = "${current.altM} m")
                    DataRow(
                        label = "Altura de la cámara",
                        value = "%.1f m".format(current.towerM),
                    )
                    DataRow(label = "Fijada", value = epochText(current.setAtEpoch))
                }
            }
        }

        item {
            SectionCard(
                title = "Leer el GPS del móvil",
                subtitle = "Junto al poste, con cielo despejado. Se promedian varias " +
                    "lecturas para poder ver si se agrupan; si no se agrupan, la lectura " +
                    "no vale por buena que parezca la precisión que declare el móvil.",
            ) {
                if (!hasLocationPermission) {
                    NoticeCard(
                        title = "Falta el permiso de ubicación precisa",
                        body = "La aproximada no sirve: da kilómetros de error, y no se " +
                            "puede situar un poste con eso. El permiso se concede desde " +
                            "el aviso de la pantalla principal.",
                        severity = Severity.WARN,
                    )
                } else if (!gps.gpsEnabled) {
                    NoticeCard(
                        title = "El GPS del móvil está apagado",
                        body = "Enciéndelo en los ajustes del teléfono y vuelve a esta " +
                            "pestana.",
                        severity = Severity.WARN,
                    )
                } else {
                    MetricRow {
                        MetricTile(
                            value = samples.size.toString(),
                            label = "Muestras",
                            size = MetricSize.MEDIUM,
                            modifier = Modifier.weight(1f),
                        )
                        MetricTile(
                            value = averaged?.let { "%.0f".format(it.accM) } ?: "-",
                            unit = "m",
                            label = if (averaged == null || precisionBuena) {
                                "Precisión"
                            } else {
                                "Precisión floja"
                            },
                            severity = when {
                                averaged == null -> Severity.NEUTRAL
                                precisionBuena -> Severity.OK
                                else -> Severity.WARN
                            },
                            size = MetricSize.MEDIUM,
                            modifier = Modifier.weight(1f),
                        )
                        MetricTile(
                            value = averaged?.let { "%.1f".format(spread) } ?: "-",
                            unit = "m",
                            label = if (averaged == null || agrupadas) {
                                "Dispersión"
                            } else {
                                "Dispersas"
                            },
                            severity = when {
                                averaged == null -> Severity.NEUTRAL
                                agrupadas -> Severity.OK
                                else -> Severity.WARN
                            },
                            size = MetricSize.MEDIUM,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    if (averaged != null) {
                        DataRow(label = "Media", value = averaged.pretty, mono = true)
                        DataRow(label = "Se guardaria como", value = averaged.source.label)
                    } else if (samples.isNotEmpty()) {
                        Text(
                            "Ninguna lectura baja de ${GpsReader.MAX_USEFUL_ACC_M.toInt()} m. " +
                                "Espera, o sal de debajo del arbolado.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(
                        text = if (reading) "Parar" else "Leer GPS",
                        emphasis = ActionEmphasis.PRIMARY,
                    ) {
                        if (reading) {
                            reading = false
                        } else {
                            samples.clear()
                            reading = true
                        }
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(
                        text = "Usar la media",
                        enabled = averaged != null,
                    ) {
                        averaged?.let {
                            lat = fmt7(it.lat)
                            lon = fmt7(it.lon)
                            alt = it.altM.toInt().toString()
                        }
                        reading = false
                    }
                }
            }
        }

        item {
            SectionCard(title = "Escribir en el nodo") {
                NumberInput("Latitud", lat, { lat = it }, "-90 a 90, en grados decimales",
                    isError = lat.toDoubleOrNull()?.let { it < -90 || it > 90 } ?: lat.isNotEmpty())
                NumberInput("Longitud", lon, { lon = it }, "-180 a 180",
                    isError = lon.toDoubleOrNull()?.let { it < -180 || it > 180 } ?: lon.isNotEmpty())
                NumberInput("Altitud del terreno (m)", alt, { alt = it }, "-500 a 5000",
                    decimals = false)
                NumberInput("Altura de la cámara sobre el suelo (m)", tower, { tower = it },
                    "0 a 100. La usa la plataforma para proyectar el pixel al terreno.",
                    signed = false)
                TextInput("Nombre del emplazamiento", name, { name = it.take(24) },
                    hint = "Máximo 24 caracteres")
                TextInput("Notas", notes, { notes = it.take(48) },
                    hint = "Máximo 48. Acceso, llaves, avisos.", singleLine = false)

                Spacer(Modifier.height(Sp.s))
                val latOk = lat.toDoubleOrNull()?.let { it >= -90 && it <= 90 } == true
                val lonOk = lon.toDoubleOrNull()?.let { it >= -180 && it <= 180 } == true
                ActionButton(
                    text = "Guardar en el nodo y encolar para la plataforma",
                    emphasis = ActionEmphasis.PRIMARY,
                    enabled = latOk && lonOk,
                ) {
                    // Solo se declara "GPS" si las coordenadas que se van a
                    // escribir son EXACTAMENTE las que leyo el GPS. Si el
                    // tecnico las ha retocado a mano, el dato es manual, y
                    // la plataforma tiene derecho a saberlo: de eso depende
                    // cuanto se fia al estimar la posicion de un fuego.
                    val usable = averaged?.takeIf {
                        fmt7(it.lat) == lat && fmt7(it.lon) == lon
                    }
                    // Y si las coordenadas son LAS MISMAS que ya tiene el nodo,
                    // se conserva su procedencia. Volver a esta pestana solo
                    // para escribir las notas de acceso degradaba un promediado
                    // real (fixSource=GPS, hAccM=4) a "a mano" con hAccM=0 — que
                    // en el contrato no significa "sin declarar" sino CERO
                    // metros de error. La plataforma decide con esos dos campos
                    // cuanto se fia al proyectar el rayo de una camara.
                    val mismasCoordenadas = current.hasFix &&
                        fmt7(current.lat) == lat && fmt7(current.lon) == lon
                    vm.savePosition(
                        lat = lat.toDouble(),
                        lon = lon.toDouble(),
                        altM = alt.toIntOrNull() ?: 0,
                        towerM = tower.toDoubleOrNull() ?: 10.0,
                        fixSource = usable?.source?.code
                            ?: if (mismasCoordenadas) current.fixSource.code
                            else FixSource.MANUAL.code,
                        hAccM = usable?.accM?.toInt()?.coerceIn(0, 255)
                            ?: if (mismasCoordenadas) current.hAccM else 0,
                        name = name,
                        notes = notes,
                    )
                }
            }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}

// Con punto siempre: en es-ES salia "38,4362176, -0,6372409" y la coma
// decimal no se distinguia de la que separa latitud y longitud.
internal fun Site.pretty(): String =
    String.format(java.util.Locale.ROOT, "%.7f, %.7f", lat, lon)
// Valores que van a un campo editable y se vuelven a leer con toDouble():
// siempre con punto. Con el locale del movil (es-ES) salia "8,00", el campo
// no lo parseaba y se guardaba el valor por defecto sin avisar.
internal fun fmt7(v: Double): String =
    if (v == 0.0) "" else String.format(java.util.Locale.ROOT, "%.7f", v)
internal fun fmt2(v: Double): String = String.format(java.util.Locale.ROOT, "%.2f", v)

internal fun epochText(epoch: Long): String {
    if (epoch <= 0) return "sin fecha"
    return java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.getDefault())
        .format(java.util.Date(epoch * 1000))
}
