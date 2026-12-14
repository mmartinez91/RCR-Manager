package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.Icon
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.ui.MonoStyle
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status

/**
 * El símbolo de cada rol: FORMA + color, nunca solo color.
 *
 * Círculo = cámara · triángulo = repetidor · cuadrado = router · anillo =
 * sin rol. Todos usan el mismo naranja corporativo: verde, amarillo y rojo se
 * reservan exclusivamente para estados operativos. Con
 * daltonismo o con la pantalla quemada por el sol, la forma es el canal que
 * queda. Única fuente de verdad de los símbolos: listas, croquis y leyenda
 * usan este componente, no cuatro hex sueltos.
 */
enum class RoleMark { CAMERA, REPEATER, ROUTER, UNSET }

/** Del enum de dominio al símbolo. */
fun Role.mark(): RoleMark = when (this) {
    Role.CAMERA -> RoleMark.CAMERA
    Role.REPEATER -> RoleMark.REPEATER
    Role.ROUTER -> RoleMark.ROUTER
    else -> RoleMark.UNSET
}

@Composable
fun RoleMarker(
    mark: RoleMark,
    modifier: Modifier = Modifier,
    size: Dp = 24.dp,
) {
    val fill = if (mark == RoleMark.UNSET) {
        MaterialTheme.colorScheme.outline
    } else {
        MaterialTheme.colorScheme.secondary
    }
    val ring = MaterialTheme.colorScheme.surface
    Canvas(modifier.size(size)) {
        val r = this.size.minDimension / 2f
        val c = Offset(this.size.width / 2f, this.size.height / 2f)
        when (mark) {
            RoleMark.CAMERA -> drawCircle(fill, r - 2.dp.toPx(), c)
            RoleMark.REPEATER -> {
                val p = Path().apply {
                    moveTo(c.x, c.y - (r - 2.dp.toPx()))
                    lineTo(c.x + (r - 2.dp.toPx()), c.y + (r - 2.dp.toPx()) * 0.8f)
                    lineTo(c.x - (r - 2.dp.toPx()), c.y + (r - 2.dp.toPx()) * 0.8f)
                    close()
                }
                drawPath(p, fill)
            }
            RoleMark.ROUTER -> drawRect(
                fill,
                topLeft = Offset(c.x - (r - 2.dp.toPx()) * 0.85f, c.y - (r - 2.dp.toPx()) * 0.85f),
                size = androidx.compose.ui.geometry.Size(
                    (r - 2.dp.toPx()) * 1.7f,
                    (r - 2.dp.toPx()) * 1.7f,
                ),
            )
            RoleMark.UNSET -> drawCircle(
                fill,
                r - 3.dp.toPx(),
                c,
                style = Stroke(width = 2.dp.toPx()),
            )
        }
        // Anillo exterior en surface: separa el simbolo de cualquier fondo
        // (fila seleccionada, croquis con rejilla detras).
        drawCircle(ring, r - 1.dp.toPx(), c, style = Stroke(width = 2.dp.toPx()))
    }
}

/**
 * Elemento de lista de nodo (emparejados, descubiertos, redes, tenants).
 *
 * REGLA DURA: una fila = UNA acción principal (el onClick). Las secundarias
 * van en `overflow` (IconButton MoreVert de 48 dp → DropdownMenu). En el
 * menú, lo destructivo va lo último, tras un divisor con aire: un desplegable
 * es un gesto a ciegas con guantes.
 *
 * Excepción única: `trailing` admite UN FilledTonalButton de 48 dp cuando su
 * acción es la MISMA que el onClick de la fila (el "Conectar"/"Dar de alta"
 * de los descubiertos).
 */
@Composable
fun NodeListItem(
    title: String,
    subtitle: String,
    modifier: Modifier = Modifier,
    mark: RoleMark? = null,
    mono: String? = null,
    badge: String? = null,
    badgeSeverity: Severity = Severity.NEUTRAL,
    severity: Severity = Severity.NEUTRAL,
    selected: Boolean = false,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    overflow: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    val subtitleColor = if (severity == Severity.NEUTRAL) {
        MaterialTheme.colorScheme.onSurfaceVariant
    } else {
        MaterialTheme.status.content(severity)
    }
    ListItem(
        headlineContent = {
            Text(
                title,
                style = MaterialTheme.typography.titleSmall,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        },
        supportingContent = {
            Column {
                Text(subtitle, style = MaterialTheme.typography.bodyMedium, color = subtitleColor)
                if (mono != null) {
                    Text(mono, style = MonoStyle.copy(fontSize = MonoStyle.fontSize * 0.94f))
                }
                if (badge != null) {
                    StatusChip(badge, severity = badgeSeverity)
                }
            }
        },
        leadingContent = when {
            leading != null -> leading
            mark != null -> ({ RoleMarker(mark) })
            else -> null
        },
        trailingContent = when {
            trailing != null && overflow != null -> ({
                Row(verticalAlignment = Alignment.CenterVertically) {
                    trailing()
                    Spacer(Modifier.width(Sp.hair))
                    overflow()
                }
            })
            trailing != null -> trailing
            overflow != null -> overflow
            onClick != null -> ({
                Icon(
                    Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            })
            else -> null
        },
        colors = ListItemDefaults.colors(
            containerColor = if (selected) {
                MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)
            } else {
                Color.Transparent
            },
        ),
        tonalElevation = 0.dp,
        shadowElevation = 0.dp,
        modifier = (if (onClick != null) modifier.clickable(onClick = onClick) else modifier)
            .heightIn(min = 68.dp),
    )
}
