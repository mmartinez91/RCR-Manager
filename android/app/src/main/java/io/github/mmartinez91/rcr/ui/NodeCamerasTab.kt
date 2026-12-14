package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.VideocamOff
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import io.github.mmartinez91.rcr.core.CamCalib
import io.github.mmartinez91.rcr.core.Site
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.EmptyState
import io.github.mmartinez91.rcr.ui.components.MetricRow
import io.github.mmartinez91.rcr.ui.components.MetricSize
import io.github.mmartinez91.rcr.ui.components.MetricTile
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.util.Bearing
import io.github.mmartinez91.rcr.util.CompassReader
import io.github.mmartinez91.rcr.vm.AppViewModel

@Composable
internal fun CamerasTab(cams: List<CamCalib>, site: Site?, vm: AppViewModel) {
    if (cams.isEmpty()) {
        ScreenList(hasFab = false) {
            item {
                EmptyState(
                    icon = Icons.Filled.VideocamOff,
                    title = "El nodo no reporta cámaras",
                    body = "Si es un nodo cámara, primero hay que decirle cuantas tiene " +
                        "en la pestana Ajustes; hasta entonces no hay nada que calibrar.",
                )
            }
        }
        return
    }
    var open by remember { mutableStateOf(cams.first().id) }

    ScreenList(hasFab = false) {
        item {
            SectionCard(
                title = "Qué cámara",
                subtitle = "El azimut es respecto al norte GEOGRÁFICO. Fija primero la " +
                    "posición del nodo: sin ella no se puede corregir la declinación " +
                    "magnética, y dos grados a 5 km son 175 m de error.",
            ) {
                ChoiceRow(
                    label = "Cámara del poste",
                    options = cams.map { it.id },
                    selected = open,
                    labelOf = { id ->
                        val label = cams.firstOrNull { it.id == id }?.label.orEmpty()
                        if (label.isEmpty()) "$id" else "$id \u00b7 $label"
                    },
                    onSelect = { open = it },
                )
            }
        }
        item {
            val cam = cams.firstOrNull { it.id == open } ?: cams.first()
            CameraEditor(cam, site, vm)
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}

@Composable
internal fun CameraEditor(cam: CamCalib, site: Site?, vm: AppViewModel) {
    var label by remember(cam) { mutableStateOf(cam.label) }
    var az by remember(cam) { mutableStateOf(fmt2(cam.azimuthDeg)) }
    var tilt by remember(cam) { mutableStateOf(fmt2(cam.tiltDeg)) }
    var fovH by remember(cam) { mutableStateOf(fmt2(cam.fovHDeg)) }
    var fovV by remember(cam) { mutableStateOf(fmt2(cam.fovVDeg)) }
    var resX by remember(cam) { mutableStateOf(cam.resX.toString()) }
    var resY by remember(cam) { mutableStateOf(cam.resY.toString()) }

    // Las tarjetas de dentro de un item de ScreenList se separan a mano: el
    // Arrangement de la lista solo separa items, no hijos de un mismo item.
    Column {
        SectionCard(
            title = "Calibración guardada",
            subtitle = "Versión ${cam.calibVersion} \u00b7 ${epochText(cam.calibratedAt)}",
        ) {
            // Azimut e inclinacion son LA calibracion: de esos dos angulos sale
            // el rumbo con el que la plataforma triangula el fuego. Van en
            // grande; el campo de vision y la resolucion son ficha tecnica.
            MetricRow {
                MetricTile(
                    value = "%.1f".format(cam.azimuthDeg),
                    unit = "\u00b0",
                    label = "Azimut",
                    mono = true,
                    size = MetricSize.MEDIUM,
                    modifier = Modifier.weight(1f),
                )
                MetricTile(
                    value = "%.1f".format(cam.tiltDeg),
                    unit = "\u00b0",
                    label = "Inclinación",
                    mono = true,
                    size = MetricSize.MEDIUM,
                    modifier = Modifier.weight(1f),
                )
            }
            Spacer(Modifier.height(Sp.xs))
            DataRow(
                label = "Campo de visión",
                value = "%.1f x %.1f".format(cam.fovHDeg, cam.fovVDeg),
            )
            DataRow(label = "Resolución", value = "${cam.resX} x ${cam.resY}")
        }

        Spacer(Modifier.height(Sp.cardGap))
        CompassCard(site) { bearing -> az = fmt2(bearing) }

        Spacer(Modifier.height(Sp.cardGap))
        SectionCard(
            title = "Cambiar",
            subtitle = "Tocar cualquier dato geometrico sube la versión de calibración " +
                "en el nodo. Cambiar solo la etiqueta no la sube: renombrar no invalida " +
                "las alertas historicas.",
        ) {
            TextInput("Etiqueta", label, { label = it.take(16) },
                hint = "Máximo 16: 'sur - barranco'")
            NumberInput("Azimut del centro de imagen (grados)", az, { az = it },
                "0 a 359.99, norte geográfico. 0 = N, 90 = E", signed = false)
            NumberInput("Inclinación (grados)", tilt, { tilt = it },
                "-90 a 90. Positivo = mira hacia abajo")
            NumberInput("Campo de visión horizontal", fovH, { fovH = it },
                "Hoja de caracteristicas de la cámara", signed = false)
            NumberInput("Campo de visión vertical", fovV, { fovV = it },
                "0.1 a 180", signed = false)
            NumberInput("Pixeles en horizontal", resX, { resX = it }, "1 a 4096",
                decimals = false, signed = false)
            NumberInput("Pixeles en vertical", resY, { resY = it }, "1 a 4096",
                decimals = false, signed = false)

            Spacer(Modifier.height(Sp.s))
            ActionButton(
                text = "Guardar cámara ${cam.id} y encolar para la plataforma",
                emphasis = ActionEmphasis.PRIMARY,
            ) {
                vm.saveCam(
                    cam.copy(
                        label = label,
                        azimuthDeg = az.toDoubleOrNull() ?: cam.azimuthDeg,
                        tiltDeg = tilt.toDoubleOrNull() ?: cam.tiltDeg,
                        fovHDeg = fovH.toDoubleOrNull() ?: cam.fovHDeg,
                        fovVDeg = fovV.toDoubleOrNull() ?: cam.fovVDeg,
                        resX = resX.toIntOrNull() ?: cam.resX,
                        resY = resY.toIntOrNull() ?: cam.resY,
                    )
                )
            }
        }
    }
}

/**
 * Brujula: se apunta el borde superior del movil en el eje optico de la camara
 * y se lee el rumbo, ya corregido a norte geografico.
 */
@Composable
internal fun CompassCard(site: Site?, onUse: (Double) -> Unit) {
    val context = LocalContext.current
    val compass = remember { CompassReader(context) }
    var live by remember { mutableStateOf(false) }
    var bearing by remember { mutableStateOf<Bearing?>(null) }

    if (live && site != null && site.hasFix) {
        LaunchedEffect(site.lat, site.lon) {
            try {
                compass.stream(site.lat, site.lon, site.altM.toDouble())
                    .collect { bearing = it }
            } catch (e: IllegalStateException) {
                live = false
            }
        }
    }

    SectionCard(
        title = "Apuntar con el móvil",
        subtitle = "Sujeta el móvil en vertical y apunta su borde superior en la " +
            "dirección a la que mira la cámara.",
    ) {
        when {
            !compass.available -> NoticeCard(
                title = "Este móvil no tiene brújula",
                body = "El azimut habrá que medirlo de otra forma y escribirlo a mano " +
                    "en el campo de abajo.",
                severity = Severity.WARN,
            )
            site == null || !site.hasFix -> NoticeCard(
                title = "Falta la posición del nodo",
                body = "Sin ella no se puede corregir la declinación magnética, y el " +
                    "rumbo que diera la brújula estaría desviado. Fíjala primero en la " +
                    "pestana Posición.",
                severity = Severity.WARN,
            )
            else -> {
                bearing?.let { b ->
                    // fillMaxWidth y no weight: aqui el padre es la Column de
                    // la tarjeta, y weight en ColumnScope significa repartir
                    // ALTO, que no es lo que se quiere y revienta en un
                    // contenedor de altura no acotada.
                    MetricTile(
                        value = "%.1f".format(b.trueDeg),
                        unit = "\u00b0",
                        label = "Rumbo geográfico",
                        mono = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(Sp.xs))
                    DataRow(
                        label = "Magnetico",
                        value = "%.1f grados".format(b.magneticDeg),
                        mono = true,
                        supporting = "Declinacion aplicada: %+.2f grados"
                            .format(b.declinationDeg),
                    )
                    if (b.needsCalibration) {
                        Spacer(Modifier.height(Sp.xs))
                        NoticeCard(
                            title = "Brújula sin calibrar",
                            body = "Mueve el móvil describiendo un ocho en el aire hasta " +
                                "que este aviso desaparezca. Sin calibrar, el rumbo puede " +
                                "irse decenas de grados.",
                            severity = Severity.WARN,
                        )
                    }
                }
                Spacer(Modifier.height(Sp.xs))
                ActionButton(
                    text = if (live) "Parar" else "Leer rumbo",
                    emphasis = ActionEmphasis.PRIMARY,
                ) { live = !live }
                Spacer(Modifier.height(Sp.xs))
                ActionButton(
                    text = "Usar este rumbo",
                    enabled = bearing != null,
                ) {
                    bearing?.let { onUse(it.trueDeg.toDouble()) }
                    live = false
                }
            }
        }
    }
}
