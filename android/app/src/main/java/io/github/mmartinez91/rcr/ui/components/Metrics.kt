package io.github.mmartinez91.rcr.ui.components

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.theme.Motion
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status

enum class MetricSize { LARGE, MEDIUM }

/**
 * El número por el que se abre la pantalla, en grande de verdad.
 *
 * Reglas que vienen del uso en campo, no del gusto:
 *   · La etiqueta va ENCIMA del número: una rejilla 2x2 se recorre por filas
 *     y la etiqueta tiene que llegar al ojo antes que la cifra.
 *   · `severity != NEUTRAL` fuerza TRES canales: color del valor + borde de
 *     2 dp + icono junto a la etiqueta. Y la pantalla que llama pone la
 *     palabra en la etiqueta ("Batería baja", no "Batería" con un número
 *     rojo): con el sol lavando el color, quedan la forma y la palabra.
 *   · El VALOR NO SE ANIMA NUNCA: un crossfade superpone dos números durante
 *     120 ms en la pantalla que se lee de ojeada. Solo el color del borde
 *     anima al cambiar la severidad.
 *   · Sin maxLines en el valor: a fontScale 1.3, truncar "87" a "8" es un
 *     número EQUIVOCADO, no un número pequeño.
 *
 * `value` es SIEMPRE String: el llamante hace .toString() y decide el formato.
 */
@Composable
fun MetricTile(
    value: String,
    label: String,
    modifier: Modifier = Modifier,
    unit: String? = null,
    severity: Severity = Severity.NEUTRAL,
    size: MetricSize = MetricSize.LARGE,
    mono: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    val borderColor by animateColorAsState(
        if (severity == Severity.NEUTRAL) {
            MaterialTheme.colorScheme.surfaceContainerHigh
        } else {
            MaterialTheme.status.content(severity)
        },
        tween(Motion.Fast),
        label = "metricBorder",
    )
    val valueColor = if (severity == Severity.NEUTRAL) {
        MaterialTheme.colorScheme.onSurface
    } else {
        MaterialTheme.status.content(severity)
    }
    val valueStyle = when (size) {
        MetricSize.LARGE -> MaterialTheme.typography.displaySmall
        MetricSize.MEDIUM -> MaterialTheme.typography.headlineMedium
    }
    val base = if (onClick != null) modifier.clickable(onClick = onClick) else modifier
    Surface(
        shape = MaterialTheme.shapes.small,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurface,
        border = if (severity == Severity.NEUTRAL) null else BorderStroke(1.dp, borderColor),
        modifier = base.heightIn(min = if (size == MetricSize.LARGE) 88.dp else 72.dp),
    ) {
        Column(Modifier.padding(Sp.s)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val icon = defaultSeverityIcon(severity)
                if (severity != Severity.NEUTRAL && icon != null) {
                    Icon(
                        icon,
                        contentDescription = null,
                        modifier = Modifier.size(Sp.iconSm),
                        tint = MaterialTheme.status.content(severity),
                    )
                    Spacer(Modifier.width(Sp.hair))
                }
                Text(
                    label,
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.height(Sp.hair))
            Row(verticalAlignment = Alignment.Bottom) {
                Text(
                    value,
                    style = if (mono) valueStyle.copy(fontFamily = FontFamily.Monospace) else valueStyle,
                    color = valueColor,
                )
                if (unit != null) {
                    Spacer(Modifier.width(Sp.hair))
                    Text(
                        unit,
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(bottom = 4.dp),
                    )
                }
            }
        }
    }
}

/**
 * Fila de MetricTile. Cada hijo lleva `Modifier.weight(1f)` puesto por el
 * llamante — la fila no lo impone porque a veces un tile pesa doble.
 */
@Composable
fun MetricRow(
    modifier: Modifier = Modifier,
    content: @Composable RowScope.() -> Unit,
) {
    Row(
        modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(Sp.s),
        content = content,
    )
}
