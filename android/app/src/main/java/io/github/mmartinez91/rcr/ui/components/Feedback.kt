package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarVisuals
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status
import kotlinx.coroutines.launch

/**
 * Mensajes de la app por Snackbar, con una asimetría que es la regla entera:
 *
 *   AVISOS  → `Short`: se van solos. "Guardado" no necesita despedida.
 *   ERRORES → `Indefinite` + botón de descarte: un fallo de escritura en el
 *             hierro NO se evapora mientras el técnico mira el poste. Se
 *             queda hasta que alguien lo lee y lo despacha.
 *
 * Sustituye al MessageBar propio, que tenía los tres defectos juntos: se
 * insertaba en el Column y empujaba la pantalla entera hacia abajo (salto de
 * layout justo al ir a tocar), su "OCULTAR" medía 55x18 dp, y pintaba
 * Color.White a mano sobre verde (2,8:1).
 */
class AppSnackbarVisuals(
    override val message: String,
    val severity: Severity,
    override val duration: SnackbarDuration,
    override val withDismissAction: Boolean = true,
    override val actionLabel: String? = null,
) : SnackbarVisuals

@Composable
fun AppSnackbarHost(hostState: SnackbarHostState, modifier: Modifier = Modifier) {
    SnackbarHost(hostState, modifier) { data ->
        val severity = (data.visuals as? AppSnackbarVisuals)?.severity ?: Severity.NEUTRAL
        // Snackbar propio y no el de M3: el texto va a bodyLarge (17 sp, se
        // lee al sol) y el descarte es un IconButton de 48 dp, no un texto.
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = MaterialTheme.status.container(severity),
            contentColor = MaterialTheme.status.onContainer(severity),
            modifier = Modifier
                .padding(Sp.m)
                .fillMaxWidth(),
        ) {
            Row(
                Modifier.padding(start = Sp.m, top = Sp.xs, bottom = Sp.xs, end = Sp.hair),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    data.visuals.message,
                    style = MaterialTheme.typography.bodyLarge,
                    modifier = Modifier.weight(1f).padding(vertical = Sp.xs),
                )
                if (data.visuals.withDismissAction) {
                    IconButton(
                        onClick = { data.dismiss() },
                        modifier = Modifier.size(Sp.touchMin),
                    ) {
                        Icon(Icons.Filled.Close, contentDescription = "Ocultar")
                    }
                }
            }
        }
    }
}

/**
 * Puente entre el estado del ViewModel (message/error) y el SnackbarHost.
 *
 * `onConsumed` se llama AL LANZAR, y el `showSnackbar` va en un scope que
 * sobrevive a la recomposición: si se consumiera después, el cambio de clave
 * del LaunchedEffect cancelaría el propio snackbar que acaba de enseñar.
 */
@Composable
fun MessageRelay(
    message: String?,
    error: String?,
    hostState: SnackbarHostState,
    onConsumed: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    LaunchedEffect(message, error) {
        val (texto, severity) = when {
            error != null -> error to Severity.DANGER
            message != null -> message to Severity.OK
            else -> return@LaunchedEffect
        }
        onConsumed()
        scope.launch {
            hostState.showSnackbar(
                AppSnackbarVisuals(
                    message = texto,
                    severity = severity,
                    duration = if (severity == Severity.DANGER) {
                        SnackbarDuration.Indefinite
                    } else {
                        SnackbarDuration.Short
                    },
                )
            )
        }
    }
}
