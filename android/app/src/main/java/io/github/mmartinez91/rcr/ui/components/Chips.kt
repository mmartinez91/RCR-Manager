package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status

/**
 * Chip de estado: una ETIQUETA, no una frase. Máximo ~24 caracteres — "Sin
 * copia", "En alarma", "Modo seguro". La frase de consecuencia va al lado en
 * bodyLarge o en el cuerpo de una NoticeCard, nunca dentro del chip.
 *
 * El icono es obligatorio cuando `severity != NEUTRAL` y no se puede quitar:
 * sustituye a los glifos ✓/⚠ escritos como texto, y es el canal que queda
 * cuando el sol se come el color.
 *
 * NUNCA en una fila con horizontalScroll cuando comunica estado: los estados
 * se apilan en vertical, todos visibles a la vez. Un "En alarma" fuera de
 * pantalla es el dato por el que existe la red, escondido.
 */
@Composable
fun StatusChip(
    text: String,
    modifier: Modifier = Modifier,
    severity: Severity = Severity.NEUTRAL,
    icon: ImageVector? = null,
    onClick: (() -> Unit)? = null,
) {
    val resolvedIcon = icon ?: defaultSeverityIcon(severity)
    if (onClick == null) {
        Surface(
            shape = MaterialTheme.shapes.extraSmall,
            color = MaterialTheme.status.container(severity),
            contentColor = MaterialTheme.status.onContainer(severity),
            modifier = modifier.heightIn(min = 32.dp),
        ) {
            Row(
                Modifier.padding(horizontal = Sp.xs, vertical = Sp.hair),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (resolvedIcon != null) {
                    Icon(
                        resolvedIcon,
                        contentDescription = null,
                        modifier = Modifier.size(Sp.iconSm),
                        tint = MaterialTheme.status.content(severity),
                    )
                    Spacer(Modifier.width(Sp.hair))
                }
                Text(
                    text,
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 2,
                )
            }
        }
    } else {
        AssistChip(
            onClick = onClick,
            label = { Text(text, style = MaterialTheme.typography.labelLarge, maxLines = 2) },
            leadingIcon = resolvedIcon?.let {
                {
                    Icon(
                        it,
                        contentDescription = null,
                        modifier = Modifier.size(AssistChipDefaults.IconSize),
                    )
                }
            },
            colors = AssistChipDefaults.assistChipColors(
                containerColor = MaterialTheme.status.container(severity),
                labelColor = MaterialTheme.status.onContainer(severity),
                leadingIconContentColor = MaterialTheme.status.content(severity),
            ),
            border = null,
            modifier = modifier.heightIn(min = Sp.touchMin),
        )
    }
}
