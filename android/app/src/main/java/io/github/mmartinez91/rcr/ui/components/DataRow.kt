package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.MonoStyle
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.status

/**
 * La fila de dato: el VALOR manda, la etiqueta es un rótulo encima.
 *
 * Invierte la jerarquía del viejo `Field` (etiqueta y valor del mismo tamaño,
 * separados por 250 dp de blanco, unidos por nada). Se construye con
 * `ListItem` de M3, que trae la altura mínima, el ritmo vertical y la
 * semántica de accesibilidad que la fila a mano no tenía.
 *
 * La severidad colorea el VALOR con el color fuerte del estado. Nunca al
 * revés: prohibido pasar un color y deducir la severidad de él.
 */
@Composable
fun DataRow(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    severity: Severity = Severity.NEUTRAL,
    mono: Boolean = false,
    supporting: String? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    val valueColor = if (severity == Severity.NEUTRAL) {
        MaterialTheme.colorScheme.onSurface
    } else {
        MaterialTheme.status.content(severity)
    }
    val rowModifier = modifier
        .fillMaxWidth()
        .heightIn(min = 64.dp)
        .let { if (onClick != null) it.clickable(onClick = onClick) else it }
    ListItem(
        headlineContent = {
            Text(
                label,
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurface,
            )
        },
        supportingContent = {
            androidx.compose.foundation.layout.Column {
                Text(
                    value,
                    style = if (mono) MonoStyle else MaterialTheme.typography.bodyMedium,
                    color = valueColor,
                )
                if (supporting != null) {
                    Text(
                        supporting,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        leadingContent = leading,
        trailingContent = trailing,
        // Transparente OBLIGATORIO: el ListItem vive dentro de tarjetas y su
        // fondo por defecto (surface) taparía el escalón de la tarjeta.
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        tonalElevation = 0.dp,
        shadowElevation = 0.dp,
        modifier = rowModifier,
    )
}
