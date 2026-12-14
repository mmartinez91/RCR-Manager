package io.github.mmartinez91.rcr.ui.components

import android.content.res.Configuration
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.LocationOff
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.ui.RcrTheme
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp

/**
 * LA GALERÍA DEL SISTEMA DE DISEÑO.
 *
 * No forma parte de la app: existe para verse en el panel de Preview de
 * Android Studio. Es lo que permite juzgar un componente sin subir a un poste
 * ni tener un nodo delante, y lo que hace evidente una regresión de contraste
 * o de truncado el mismo día que se introduce.
 *
 * CÓMO SE USA. Abre este fichero en Android Studio y pulsa "Split" o "Design"
 * arriba a la derecha del editor. Cada función marcada con [PreviewsUi] se
 * pinta TRES veces: en claro, en oscuro y con el texto al 130 %. Las tres
 * importan y por eso van juntas:
 *   · oscuro, porque media app se usa de noche y los fallos de contraste solo
 *     salen en uno de los dos temas (el login tenía 1,36:1 y en claro se veía
 *     perfecto);
 *   · 130 %, porque es donde un valor se trunca, y un valor truncado no es un
 *     valor corto: es un valor equivocado.
 *
 * Los datos son inventados a propósito y con los peores casos dentro: nombres
 * largos, cero vecinos, batería baja. Un preview con datos amables no enseña
 * nada.
 */
@Preview(name = "claro", showBackground = true, widthDp = 400)
@Preview(
    name = "oscuro",
    showBackground = true,
    widthDp = 400,
    uiMode = Configuration.UI_MODE_NIGHT_YES,
)
@Preview(name = "texto 130%", showBackground = true, widthDp = 400, fontScale = 1.3f)
annotation class PreviewsUi

/** Marco común: tema + superficie + el gutter de una pantalla real. */
@Composable
private fun Marco(content: @Composable () -> Unit) {
    RcrTheme {
        Surface(color = MaterialTheme.colorScheme.surface) {
            Column(Modifier.padding(Sp.gutter)) { content() }
        }
    }
}

// ---------------------------------------------------------------------------
// Filas de dato
// ---------------------------------------------------------------------------

@PreviewsUi
@Composable
private fun GaleriaDataRow() = Marco {
    DataRow(label = "Nombre", value = "Turo de l'Home")
    DataRow(label = "Huella", value = "B98D", mono = true)
    DataRow(label = "Batería", value = "18%  (3410 mV)", severity = Severity.DANGER)
    DataRow(label = "Aire restante", value = "0 s", severity = Severity.WARN)
    DataRow(label = "Vecinos", value = "4", severity = Severity.OK)
    DataRow(
        label = "Origen",
        value = "GPS promediado",
        severity = Severity.OK,
        supporting = "Fijada el 2026-08-30 11:24",
    )
}

// ---------------------------------------------------------------------------
// Métricas
// ---------------------------------------------------------------------------

@PreviewsUi
@Composable
private fun GaleriaMetricas() = Marco {
    MetricRow {
        MetricTile(
            value = "18",
            unit = "%",
            label = "Batería baja",
            severity = Severity.DANGER,
            size = MetricSize.MEDIUM,
            modifier = Modifier.weight(1f),
        )
        MetricTile(
            value = "0",
            label = "Sin vecinos",
            severity = Severity.DANGER,
            size = MetricSize.MEDIUM,
            modifier = Modifier.weight(1f),
        )
        MetricTile(
            value = "612",
            unit = "s",
            label = "Aire",
            size = MetricSize.MEDIUM,
            modifier = Modifier.weight(1f),
        )
    }
    Spacer(Modifier.height(Sp.s))
    MetricTile(value = "127.4", unit = "°", label = "Azimut", mono = true)
}

// ---------------------------------------------------------------------------
// Tarjetas
// ---------------------------------------------------------------------------

@PreviewsUi
@Composable
private fun GaleriaTarjetas() = Marco {
    HeroCard(
        overline = "Bluetooth · -62 dBm",
        title = "CAM-7",
        subtitle = "Turo de l'Home",
        severity = Severity.DANGER,
    ) {
        MetricRow {
            MetricTile(
                value = "18", unit = "%", label = "Batería baja",
                severity = Severity.DANGER, size = MetricSize.MEDIUM,
                modifier = Modifier.weight(1f),
            )
            MetricTile(
                value = "0", label = "Sin vecinos", severity = Severity.DANGER,
                size = MetricSize.MEDIUM, modifier = Modifier.weight(1f),
            )
        }
    }
    Spacer(Modifier.height(Sp.cardGap))
    CollapsibleCard(title = "Red de malla", subtitle = "Sierra-Norte  ·  B98D") {
        DataRow(label = "Derivación", value = "PBKDF2-HMAC-SHA256, 10000 iteraciones")
        DataRow(label = "Sal", value = "RCR-MESH:Sierra-Norte", mono = true)
    }
}

@PreviewsUi
@Composable
private fun GaleriaAvisos() = Marco {
    NoticeCard(
        title = "Modo seguro",
        body = "El nodo ha arrancado sin WiFi ni ISAPI. No hablará con las cámaras IP.",
        severity = Severity.DANGER,
    ) {
        ActionButton(text = "Reiniciar el nodo", emphasis = ActionEmphasis.PRIMARY) {}
    }
    Spacer(Modifier.height(Sp.cardGap))
    NoticeCard(
        title = "Sin posición",
        body = "La plataforma no puede situar el fuego que vea este poste.",
        severity = Severity.WARN,
        icon = Icons.Filled.LocationOff,
    ) {
        ActionButton(text = "Tomar posición", emphasis = ActionEmphasis.PRIMARY) {}
    }
    Spacer(Modifier.height(Sp.cardGap))
    NoticeCard(
        title = "Alta completada",
        body = "El código se ha guardado en este móvil.",
        severity = Severity.OK,
    )
}

// ---------------------------------------------------------------------------
// Estado, listas y botones
// ---------------------------------------------------------------------------

@PreviewsUi
@Composable
private fun GaleriaEstadoYListas() = Marco {
    Row {
        StatusChip("te oye", severity = Severity.OK)
        Spacer(Modifier.width(Sp.xs))
        StatusChip("caducado", severity = Severity.WARN)
        Spacer(Modifier.width(Sp.xs))
        StatusChip("NO te oye", severity = Severity.DANGER)
    }
    Spacer(Modifier.height(Sp.s))
    NodeListItem(
        title = "Turo de l'Home",
        subtitle = "Cámara · nodo 1",
        mark = Role.CAMERA.mark(),
        badge = "te oye",
        badgeSeverity = Severity.OK,
        onClick = {},
    )
    NodeListItem(
        title = "Repetidor Coll de la Creu del Terme",
        subtitle = "Repetidor · nodo 3",
        mark = Role.REPEATER.mark(),
        mono = "vuelta -95 dBm  ·  histórico -80…-110 dBm",
        badge = "NO te oye",
        badgeSeverity = Severity.DANGER,
        onClick = {},
    )
    NodeListItem(
        title = "Router Fogars",
        subtitle = "Router · nodo 4",
        mark = Role.ROUTER.mark(),
        onClick = {},
    )
}

@PreviewsUi
@Composable
private fun GaleriaBotones() = Marco {
    ActionButton(
        text = "Guardar en el nodo y encolar para la plataforma",
        emphasis = ActionEmphasis.PRIMARY,
    ) {}
    Spacer(Modifier.height(Sp.xs))
    ActionButton(text = "Releer", icon = Icons.Filled.Refresh) {}
    Spacer(Modifier.height(Sp.xs))
    ActionButton(text = "Usar la media", enabled = false) {}
    Spacer(Modifier.height(Sp.xs))
    DestructiveButton(
        text = "Reiniciar el nodo",
        confirm = ConfirmSpec(
            title = "¿Reiniciar el nodo?",
            body = "El nodo deja de dar servicio mientras arranca.",
            confirmLabel = "Reiniciar",
        ),
    ) {}
}

@PreviewsUi
@Composable
private fun GaleriaVaciosYCodigo() = Marco {
    MonoBlock(text = "K7M4-2QX9-8HTB-5PWZ", caption = "CÓDIGO DE EMPAREJAMIENTO")
    Spacer(Modifier.height(Sp.cardGap))
    EmptyState(
        icon = Icons.Filled.LocationOff,
        title = "El nodo no reporta cámaras",
        body = "Hay que decirle cuántas tiene en la pestaña Ajustes.",
        primaryAction = {
            ActionButton(text = "Ir a Ajustes", emphasis = ActionEmphasis.PRIMARY) {}
        },
    )
}
