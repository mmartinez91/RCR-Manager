package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.semantics.Role as SemRole
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryScrollableTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.Tab as M3Tab
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.MonoCode
import io.github.mmartinez91.rcr.ui.theme.Sp

/**
 * El armazón de toda pantalla de sección: gutter lateral, hueco uniforme
 * entre tarjetas, imePadding (ninguna pantalla con campos deja el botón bajo
 * el teclado) y sitio para el FAB al final.
 *
 * El gutter vive AQUÍ y solo aquí: cuando una pantalla adopta ScreenList,
 * retira el padding lateral de sus tarjetas.
 */
@Composable
fun ScreenList(
    modifier: Modifier = Modifier,
    state: LazyListState = rememberLazyListState(),
    hasFab: Boolean = true,
    content: LazyListScope.() -> Unit,
) {
    LazyColumn(
        modifier.fillMaxSize().imePadding(),
        state = state,
        contentPadding = PaddingValues(
            start = Sp.gutter,
            end = Sp.gutter,
            top = Sp.xs,
            bottom = if (hasFab) Sp.listBottom else Sp.l,
        ),
        verticalArrangement = Arrangement.spacedBy(Sp.cardGap),
        content = content,
    )
}

/**
 * Las pestañas de la ficha del nodo.
 *
 * `PrimaryScrollableTabRow` y no `ScrollableTabRow` — no porque la segunda
 * esté deprecada (no lo está), sino porque su indicador a ancho completo es
 * la firma visual de Material 2. El `edgePadding` corto enseña que hay más
 * pestañas a la derecha.
 */
@Composable
fun NodeTabs(
    titles: List<String>,
    selected: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
    icons: List<ImageVector>? = null,
) {
    // Con iconos y pocas pestanas, barra FIJA de anchos iguales (la ficha de
    // dispositivo de UniFi): todas a la vista, sin la ultima cortada por el
    // borde. Con siete pestanas de texto no cabia ni la quinta.
    if (icons != null && titles.size <= 5) {
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            modifier = modifier.fillMaxWidth().padding(horizontal = Sp.gutter, vertical = Sp.xs),
        ) {
            Row(Modifier.fillMaxWidth().padding(Sp.hair)) {
                titles.forEachIndexed { i, title ->
                    val isSelected = i == selected
                    Surface(
                        shape = MaterialTheme.shapes.small,
                        color = if (isSelected) {
                            MaterialTheme.colorScheme.primary.copy(alpha = 0.16f)
                        } else {
                            androidx.compose.ui.graphics.Color.Transparent
                        },
                        contentColor = if (isSelected) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = Sp.touchMin)
                            .selectable(
                                selected = isSelected,
                                role = SemRole.Tab,
                                onClick = { onSelect(i) },
                            ),
                    ) {
                        Column(
                            Modifier.padding(vertical = Sp.xs),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Icon(icons[i], contentDescription = null, modifier = Modifier.size(22.dp))
                            Text(
                                title,
                                style = MaterialTheme.typography.labelMedium,
                                maxLines = 1,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                        }
                    }
                }
            }
        }
        return
    }
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        modifier = modifier.fillMaxWidth().padding(horizontal = Sp.gutter, vertical = Sp.xs),
    ) {
        Row(
            Modifier
                .horizontalScroll(rememberScrollState())
                .padding(Sp.hair),
        ) {
            titles.forEachIndexed { i, title ->
                val isSelected = i == selected
                Surface(
                    shape = MaterialTheme.shapes.small,
                    color = if (isSelected) {
                        MaterialTheme.colorScheme.primary.copy(alpha = 0.16f)
                    } else {
                        androidx.compose.ui.graphics.Color.Transparent
                    },
                    contentColor = if (isSelected) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    modifier = Modifier
                        .heightIn(min = Sp.touchMin)
                        .clickable { onSelect(i) },
                ) {
                    Box(
                        Modifier.padding(horizontal = Sp.m, vertical = Sp.s),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(title, style = MaterialTheme.typography.titleSmall)
                    }
                }
            }
        }
    }
}

/**
 * Estado vacío: cuando la lista vacía ES el motivo de la pantalla.
 *
 * Nunca sustituye contenido que sigue siendo accionable: en el mapa reemplaza
 * solo la tarjeta del croquis; la lista "Sin posición" se pinta siempre.
 * Las acciones se pasan como lambdas.
 */
@Composable
fun EmptyState(
    icon: ImageVector,
    title: String,
    body: String,
    modifier: Modifier = Modifier,
    primaryAction: (@Composable () -> Unit)? = null,
    secondaryAction: (@Composable () -> Unit)? = null,
) {
    Column(
        modifier.fillMaxWidth().padding(horizontal = Sp.l, vertical = Sp.xxl),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(
            icon,
            contentDescription = null,
            Modifier.size(Sp.iconLg),
            tint = MaterialTheme.colorScheme.secondary,
        )
        Text(
            title,
            style = MaterialTheme.typography.titleLarge,
            color = MaterialTheme.colorScheme.onSurface,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = Sp.m),
        )
        Text(
            body,
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = Sp.xs).widthIn(max = 360.dp),
        )
        if (primaryAction != null) {
            Box(Modifier.padding(top = Sp.l).widthIn(max = 320.dp)) { primaryAction() }
        }
        if (secondaryAction != null) {
            Box(Modifier.padding(top = Sp.xs)) { secondaryAction() }
        }
    }
}

/**
 * El código que se transcribe A MANO: exactamente un uso, el código de
 * emparejamiento. MAC, IP y huellas van en DataRow(mono = true).
 *
 * SIN botón de copiar, a propósito: el código de emparejamiento en el
 * portapapeles es una clave en el portapapeles — el invariante "ninguna
 * clave ni frase de paso en registros ni en el portapapeles" existe para
 * esto. 32 sp monoespaciada con tracking: el 0/O y el 1/l de una
 * proporcional son el error que deja placas inalcanzables.
 */
@Composable
fun MonoBlock(
    text: String,
    modifier: Modifier = Modifier,
    caption: String? = null,
) {
    Surface(
        shape = MaterialTheme.shapes.small,
        color = MaterialTheme.colorScheme.surfaceContainerHighest,
        contentColor = MaterialTheme.colorScheme.onSurface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(Sp.m),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            if (caption != null) {
                Text(
                    caption,
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = Sp.xs),
                )
            }
            Text(text, style = MonoCode, textAlign = TextAlign.Center)
        }
    }
}

/**
 * Cáscara de pantalla completa, para pantallas bloqueantes o de puerta.
 *
 * El `footer` va FUERA del scroll, siempre visible: la lección de la pantalla
 * del código de emparejamiento (el botón de continuar no puede quedar bajo el
 * pliegue en la única pantalla de la que no se puede salir). Hoy la usa esa
 * pantalla; mañana el LOGIN usará esta misma cáscara.
 *
 * NO ES UN SCAFFOLD, y no es un detalle: esta cáscara se compone DENTRO del
 * Scaffold de MainActivity. Dos Scaffold anidados aplican los insets del
 * sistema dos veces y el contenido baja el alto de la barra de estado de más.
 * `Column` + `weight(1f)` da el mismo contrato —zona que hace scroll arriba,
 * pie fijo abajo— y funciona igual anidada que a pantalla completa.
 *
 * NO LLEVA NI UN TEXTO DENTRO: ni "bienvenido", ni marca, ni dominio. Todo
 * por parámetro — es el contrato que hace viables las plantillas de proyecto.
 */
@Composable
fun FullScreenPane(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    footer: (@Composable ColumnScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surface,
        contentColor = MaterialTheme.colorScheme.onSurface,
        modifier = modifier.fillMaxSize(),
    ) {
        Column(Modifier.fillMaxSize().imePadding()) {
            Column(
                Modifier
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = Sp.l),
            ) {
                Text(
                    title,
                    style = MaterialTheme.typography.headlineSmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(top = Sp.m),
                )
                if (subtitle != null) {
                    Text(
                        subtitle,
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = Sp.hair),
                    )
                }
                Spacer(Modifier.height(Sp.m))
                content()
                Spacer(Modifier.height(Sp.m))
            }
            if (footer != null) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainer,
                    contentColor = MaterialTheme.colorScheme.onSurface,
                    tonalElevation = 0.dp,
                ) {
                    Column(Modifier.fillMaxWidth().padding(Sp.m)) {
                        footer()
                    }
                }
            }
        }
    }
}
