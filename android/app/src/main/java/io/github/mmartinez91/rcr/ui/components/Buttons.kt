package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status

/**
 * Dos énfasis, y lo destructivo NO es un énfasis: es otro tipo.
 *
 *   PRIMARY  la acción de la tarjeta. Button relleno; dentro de una
 *            NoticeCard se tiñe del estado de la tarjeta (LocalSeverity).
 *   SUPPORT  todo lo demás. FilledTonalButton: al sol se ve mucho mejor que
 *            un contorno de 1 dp, y libera el contorno para significar
 *            "cuidado" (DestructiveButton).
 */
enum class ActionEmphasis { PRIMARY, SUPPORT }

data class ConfirmSpec(
    val title: String,
    val body: String,
    val confirmLabel: String,
    val dismissLabel: String = "Cancelar",
)

/**
 * El diálogo de confirmación APILA los botones a ancho completo: cancelar
 * arriba, lo confirmado abajo con aire. Dos botones a 8 dp al final de un
 * diálogo, con guantes, es una moneda al aire delante de "Reiniciar el nodo".
 */
@Composable
private fun ConfirmDialog(
    spec: ConfirmSpec,
    destructive: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(spec.title) },
        text = { Text(spec.body, style = MaterialTheme.typography.bodyLarge) },
        confirmButton = {
            Column(Modifier.fillMaxWidth()) {
                FilledTonalButton(
                    onClick = onDismiss,
                    modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
                ) { Text(spec.dismissLabel) }
                Spacer(Modifier.height(Sp.m))
                Button(
                    onClick = onConfirm,
                    modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
                    colors = if (destructive) {
                        ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.status.danger,
                            contentColor = MaterialTheme.status.dangerOnContent,
                        )
                    } else {
                        ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.secondaryContainer,
                            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                        )
                    },
                ) { Text(spec.confirmLabel) }
            }
        },
        dismissButton = null,
    )
}

@Composable
fun ActionButton(
    text: String,
    modifier: Modifier = Modifier,
    emphasis: ActionEmphasis = ActionEmphasis.SUPPORT,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    confirm: ConfirmSpec? = null,
    onClick: () -> Unit,
) {
    var asking by remember { mutableStateOf(false) }
    val act: () -> Unit = if (confirm != null) ({ asking = true }) else onClick
    val content: @Composable () -> Unit = {
        if (icon != null) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(Sp.iconSm))
            Spacer(Modifier.width(Sp.xs))
        }
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
    when (emphasis) {
        ActionEmphasis.PRIMARY -> {
            // Dentro de una NoticeCard, el primario se tiñe del estado de la
            // tarjeta: el boton de "Subir ahora" en un aviso rojo es rojo.
            val ambient = LocalSeverity.current
            Button(
                onClick = act,
                enabled = enabled,
                colors = if (ambient != Severity.NEUTRAL) {
                    ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.status.content(ambient),
                        contentColor = MaterialTheme.status.onContent(ambient),
                    )
                } else {
                    ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.secondaryContainer,
                        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                    )
                },
                modifier = modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
            ) { content() }
        }
        // Colores propios y no los del tonal por defecto: este toma
        // secondaryContainer, que en este tema es el MISMO naranja que el
        // primario. Dos acciones en una tarjeta ("Ver redes" / "Crear red")
        // salian identicas y no se sabia cual era la buena.
        ActionEmphasis.SUPPORT -> FilledTonalButton(
            onClick = act,
            enabled = enabled,
            colors = ButtonDefaults.filledTonalButtonColors(
                containerColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.16f),
                contentColor = MaterialTheme.colorScheme.primary,
            ),
            modifier = modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
        ) { content() }
    }
    if (asking && confirm != null) {
        ConfirmDialog(
            spec = confirm,
            destructive = false,
            onConfirm = { asking = false; onClick() },
            onDismiss = { asking = false },
        )
    }
}

/**
 * Lo irreversible. `confirm` NO es nulable: el compilador exige la
 * confirmación — un `require()` en runtime habría sido un crash en
 * composición, en release, en el monte.
 */
@Composable
fun DestructiveButton(
    text: String,
    confirm: ConfirmSpec,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    var asking by remember { mutableStateOf(false) }
    OutlinedButton(
        onClick = { asking = true },
        enabled = enabled,
        border = BorderStroke(1.dp, MaterialTheme.status.danger),
        colors = ButtonDefaults.outlinedButtonColors(
            contentColor = MaterialTheme.status.danger,
        ),
        modifier = modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
    ) {
        Icon(
            icon ?: Icons.Filled.Warning,
            contentDescription = null,
            modifier = Modifier.size(Sp.iconSm),
        )
        Spacer(Modifier.width(Sp.xs))
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
    if (asking) {
        ConfirmDialog(
            spec = confirm,
            destructive = true,
            onConfirm = { asking = false; onClick() },
            onDismiss = { asking = false },
        )
    }
}

/**
 * El FAB de la sección. SIN `enabled`: un FAB nunca está muerto.
 *
 * Un FAB "deshabilitado" con alfa es invisible al sol y se traga el toque sin
 * decir nada. El contrato es del llamante (MainActivity):
 *   · con una operación en curso (busy != null), el FAB NO SE COMPONE — el
 *     velo no lo cubre, ocultarlo es la barrera;
 *   · si falta una precondición, el FAB CAMBIA de acción ("Conceder
 *     permisos"), no se apaga.
 * Y nunca se esconde al hacer scroll: si la acción principal desaparece,
 * deja de ser fiable.
 */
@Composable
fun PrimaryAction(
    text: String,
    icon: ImageVector,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    badge: Int = 0,
) {
    val fab: @Composable () -> Unit = {
        ExtendedFloatingActionButton(
            text = { Text(text, style = MaterialTheme.typography.labelLarge) },
            icon = { Icon(icon, contentDescription = null) },
            onClick = onClick,
            expanded = true,
            containerColor = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
            modifier = modifier.heightIn(min = Sp.touchWrite),
        )
    }
    if (badge > 0) {
        BadgedBox(badge = { Badge { Text(badge.toString()) } }) { fab() }
    } else {
        fab()
    }
}
