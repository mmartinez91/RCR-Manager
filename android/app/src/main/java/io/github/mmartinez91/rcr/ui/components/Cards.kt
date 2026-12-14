package io.github.mmartinez91.rcr.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.PriorityHigh
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.theme.Motion
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status

/**
 * La severidad ambiental de una NoticeCard: ActionButton la lee para teñirse
 * del estado de la tarjeta en la que vive, sin que cada llamada la repita.
 */
internal val LocalSeverity = compositionLocalOf { Severity.NEUTRAL }

/** El icono por defecto de cada severidad. Único mapa, compartido. */
internal fun defaultSeverityIcon(severity: Severity): ImageVector? = when (severity) {
    Severity.OK -> Icons.Filled.Check
    Severity.WARN -> Icons.Filled.Warning
    Severity.DANGER -> Icons.Filled.PriorityHigh
    Severity.NEUTRAL -> null
}

/**
 * Rótulo entre grupos de una misma lista. En caja normal, nunca mayúsculas;
 * se alinea por el gutter de ScreenList, sin padding lateral propio.
 */
@Composable
fun SectionHeader(
    text: String,
    modifier: Modifier = Modifier,
) {
    Text(
        text,
        style = MaterialTheme.typography.titleMedium,
        color = MaterialTheme.colorScheme.onSurface,
        modifier = modifier.padding(top = Sp.s, bottom = Sp.hair),
    )
}

/**
 * La tarjeta que MANDA en la pantalla. Exactamente una por pantalla, siempre
 * el primer item (salvo que un aviso urgente la desplace).
 *
 * La jerarquía al sol la lleva el BORDE de 2 dp y el título en headlineSmall,
 * no el escalón tonal: con brillo al máximo, los surfaceContainer* son un
 * solo blanco.
 */
@Composable
fun HeroCard(
    title: String,
    modifier: Modifier = Modifier,
    overline: String? = null,
    subtitle: String? = null,
    severity: Severity = Severity.NEUTRAL,
    content: @Composable ColumnScope.() -> Unit,
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
            contentColor = MaterialTheme.colorScheme.onSurface,
        ),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        border = if (severity == Severity.NEUTRAL) null else BorderStroke(
            2.dp,
            MaterialTheme.status.content(severity),
        ),
        shape = MaterialTheme.shapes.medium,
    ) {
        Column(Modifier.padding(Sp.cardPadding)) {
            if (overline != null) {
                Text(
                    overline,
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                title,
                style = MaterialTheme.typography.headlineSmall,
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (subtitle != null) {
                Text(
                    subtitle,
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = Sp.hair),
                )
            }
            Spacer(Modifier.height(Sp.xs))
            content()
        }
    }
}

/**
 * El muro de datos, plegado. Para lo que se consulta una vez de cada veinte:
 * detalles técnicos, derivación de la clave, separaciones.
 *
 * REGLA DURA: nunca contiene una acción ni un control. Una tarjeta con
 * botones dentro no se pliega — se busca el botón y no está, y eso en campo
 * es una función que ha desaparecido.
 */
@Composable
fun CollapsibleCard(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    initiallyExpanded: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    var expanded by rememberSaveable { mutableStateOf(initiallyExpanded) }
    val rotation by animateFloatAsState(
        if (expanded) 180f else 0f,
        tween(Motion.Normal),
        label = "chevron",
    )
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
            contentColor = MaterialTheme.colorScheme.onSurface,
        ),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        border = null,
        shape = MaterialTheme.shapes.medium,
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = Sp.touchMin)
                .clickable { expanded = !expanded }
                .padding(horizontal = Sp.cardPadding, vertical = Sp.s),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    title,
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                if (subtitle != null) {
                    Text(
                        subtitle,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Icon(
                Icons.Filled.ExpandMore,
                contentDescription = if (expanded) "Plegar" else "Desplegar",
                modifier = Modifier.rotate(rotation),
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        AnimatedVisibility(
            visible = expanded,
            enter = expandVertically(tween(Motion.Normal, easing = Motion.EnterEasing)) +
                fadeIn(tween(Motion.Fast)),
            exit = shrinkVertically(tween(Motion.Normal, easing = Motion.ExitEasing)) +
                fadeOut(tween(Motion.Fast)),
        ) {
            Column(
                Modifier.padding(start = Sp.cardPadding, end = Sp.cardPadding, bottom = Sp.cardPadding),
            ) {
                content()
            }
        }
    }
}

/**
 * Aviso accionable: algo que hay que HACER, con su consecuencia explicada y
 * su acción al lado.
 *
 * EL TOPE ES DE TRES, y es un tope sobre lo que la PANTALLA decide enseñar, no
 * sobre lo que le pasa al nodo. Si al diseñar una pantalla salen cuatro avisos
 * de rutina, sobra uno. Pero cuando cuatro condiciones graves coinciden de
 * verdad —un nodo a la vez en modo seguro, colgándose, sin cámaras y sin
 * posición— se pintan las cuatro: esconder una para respetar un número es
 * decidir por el técnico cuál de sus cuatro averías no merece saberse.
 * Inicio y la pestaña Estado pueden llegar a cuatro por esa vía, y es
 * deliberado.
 *
 * LA BANDA DE 4 dp SE QUEDA además del relleno teñido: el par de contraste da
 * 13,26:1 en laboratorio, pero con gafas polarizadas al mediodía un relleno
 * pálido se lava a blanco. La banda es forma y posición, que sobreviven al
 * reflejo. El estado se dice tres veces: color, forma y palabra.
 */
@Composable
fun NoticeCard(
    title: String,
    body: String,
    modifier: Modifier = Modifier,
    severity: Severity = Severity.DANGER,
    icon: ImageVector? = null,
    action: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val resolvedIcon = icon ?: defaultSeverityIcon(severity)
    CompositionLocalProvider(LocalSeverity provides severity) {
        Card(
            modifier = modifier.fillMaxWidth(),
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.status.container(severity),
                contentColor = MaterialTheme.status.onContainer(severity),
            ),
            elevation = CardDefaults.cardElevation(0.dp, 0.dp, 0.dp, 0.dp, 0.dp, 0.dp),
            shape = MaterialTheme.shapes.medium,
        ) {
            // IntrinsicSize.Min hace que la fila mida lo que mide su hijo mas
            // alto ANTES de repartir, y asi la banda puede pedir todo el alto
            // sin provocar un ciclo de medida. Sin esto hay que fijar un alto
            // a mano y la banda se descuadra en cuanto el texto crece.
            Row(Modifier.height(IntrinsicSize.Min)) {
                Box(
                    Modifier
                        .width(4.dp)
                        .fillMaxHeight()
                        .background(MaterialTheme.status.content(severity)),
                )
                Column(Modifier.padding(Sp.cardPadding)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (resolvedIcon != null) {
                            Icon(
                                resolvedIcon,
                                contentDescription = null,
                                modifier = Modifier.size(Sp.icon),
                                tint = MaterialTheme.status.content(severity),
                            )
                            Spacer(Modifier.width(Sp.xs))
                        }
                        Text(title, style = MaterialTheme.typography.titleLarge)
                    }
                    Spacer(Modifier.height(Sp.hair))
                    Text(body, style = MaterialTheme.typography.bodyLarge)
                    if (action != null) {
                        Spacer(Modifier.height(Sp.s))
                        action()
                    }
                }
            }
        }
    }
}
