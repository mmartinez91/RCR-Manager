package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.semantics.Role as SemRole
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.components.ChipChoice
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.SegmentedChoice
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status
import kotlinx.coroutines.delay

/** Acción principal de marca: naranja en toda la app, como en el login. */
@Composable
fun BrandButton(
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    content: @Composable RowScope.() -> Unit,
) {
    Button(
        onClick = onClick,
        modifier = modifier,
        enabled = enabled,
        colors = ButtonDefaults.buttonColors(
            containerColor = MaterialTheme.colorScheme.secondaryContainer,
            contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
        ),
        content = content,
    )
}

/**
 * Bloque con título: la tarjeta por defecto de toda la app.
 *
 * LO QUE CAMBIÓ Y POR QUÉ. El título era `labelMedium` 13 sp en MAYÚSCULAS
 * naranja (3,76:1) — la cabecera de PreferenceCategory de Android Holo,
 * repetida 56 veces. Ahora `titleMedium` 18 sp en `onSurface`, en caja
 * normal. La jerarquía al sol la lleva el BORDE y el peso tipográfico, no el
 * escalón tonal: al máximo de brillo los `surfaceContainer*` son un solo
 * blanco.
 *
 * `severity != NEUTRAL` tiñe el borde con el color fuerte del estado: la
 * tarjeta entera dice "esto no es rutina" sin depender de leerla.
 *
 * SIN PADDING PROPIO. Lo tuvo mientras duro la migracion, para que las
 * pantallas que aun no estaban en `ScreenList` no quedaran pegadas al borde.
 * Ya no queda ninguna: el margen lateral y el hueco entre tarjetas los pone
 * `ScreenList`, y ponerlos dos veces daba 28 dp de margen en las pantallas
 * que ya habian migrado.
 */
@Composable
fun SectionCard(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    severity: Severity = Severity.NEUTRAL,
    leadingIcon: ImageVector? = null,
    trailing: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit,
) {
    Card(
        modifier = modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
            contentColor = MaterialTheme.colorScheme.onSurface,
        ),
        elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        border = if (severity == Severity.NEUTRAL) null else BorderStroke(
            1.dp,
            MaterialTheme.status.content(severity),
        ),
        shape = MaterialTheme.shapes.medium,
    ) {
        Column(Modifier.padding(Sp.cardPadding)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (leadingIcon != null) {
                    Icon(
                        leadingIcon,
                        contentDescription = null,
                        modifier = Modifier.size(Sp.icon),
                        tint = if (severity == Severity.NEUTRAL) {
                            MaterialTheme.colorScheme.secondary
                        } else {
                            MaterialTheme.status.content(severity)
                        },
                    )
                    Spacer(Modifier.width(Sp.xs))
                }
                Text(
                    title,
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.weight(1f),
                )
                trailing?.invoke(this)
            }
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
 * Selector de un conjunto CERRADO de valores.
 *
 * Existe porque el nodo solo acepta tres potencias, tres cadencias y tres
 * contrastes. Un campo libre aquí acabaría enseñando "valor fuera de rango"
 * por algo que se puede evitar de raíz: si el nodo no lo admite, la app no lo
 * ofrece. Los valores son los mismos que giran en el menú del OLED
 * (include/ui_menus.h).
 *
 * EL REPARTO ES INTERNO para que los once sitios de uso no cambien: 2..4
 * opciones de etiqueta corta van a un grupo segmentado (un control, 56 dp);
 * lo demás, a chips que ENVUELVEN en líneas — nunca un carrusel horizontal.
 * El umbral de longitud es una aproximación al ancho real del segmento
 * (~34 caracteres útiles repartidos entre las opciones); si una etiqueta
 * trunca, el grupo entero cambia de forma antes que perder un carácter: un
 * ajuste de potencia truncado es un ajuste mal puesto en silencio.
 */
@Composable
fun <T> ChoiceRow(
    label: String,
    options: List<T>,
    selected: T,
    labelOf: (T) -> String,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    supporting: String? = null,
    enabled: Boolean = true,
) {
    val cabeEnSegmentos = options.size in 2..4 &&
        options.all { labelOf(it).length <= 34 / options.size }
    if (cabeEnSegmentos) {
        SegmentedChoice(label, options, selected, labelOf, onSelect, modifier, supporting, enabled)
    } else {
        ChipChoice(label, options, selected, labelOf, onSelect, modifier, supporting, enabled)
    }
}

/**
 * Fila de interruptor: LA FILA ENTERA es el objetivo, no el Switch.
 *
 * `onCheckedChange = null` en el Switch es obligatorio: sin él, el Switch y el
 * `toggleable` de la fila compiten por el mismo gesto. El caso que arregla es
 * el peor objetivo que tenía la app: "He anotado el código" — la casilla de la
 * que depende poder continuar tras un alta — medía 52x48 dp; ahora es una fila
 * completa de 48 dp con rol semántico de interruptor.
 */
@Composable
fun SwitchRow(
    label: String,
    checked: Boolean,
    modifier: Modifier = Modifier,
    supporting: String? = null,
    enabled: Boolean = true,
    // Ultimo a proposito: SwitchRow("X", checked) { ... } compila, que es como
    // lo llaman la mitad de los sitios.
    onChange: (Boolean) -> Unit,
) {
    ListItem(
        headlineContent = { Text(label, style = MaterialTheme.typography.bodyLarge) },
        supportingContent = supporting?.let {
            {
                Text(
                    it,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        trailingContent = {
            Switch(checked = checked, onCheckedChange = null, enabled = enabled)
        },
        colors = ListItemDefaults.colors(containerColor = Color.Transparent),
        tonalElevation = 0.dp,
        shadowElevation = 0.dp,
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = Sp.touchMin)
            .toggleable(
                value = checked,
                enabled = enabled,
                role = SemRole.Switch,
                onValueChange = onChange,
            ),
    )
}

@Composable
fun TextInput(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    hint: String? = null,
    keyboard: KeyboardType = KeyboardType.Text,
    mono: Boolean = false,
    singleLine: Boolean = true,
    isError: Boolean = false,
    enabled: Boolean = true,
    trailingIcon: (@Composable () -> Unit)? = null,
    visualTransformation: VisualTransformation = VisualTransformation.None,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label) },
        // El supporting hereda bodySmall de M3 (12 sp): se fuerza bodyMedium.
        // Los rangos de los campos numéricos son límites del firmware y se
        // leen al sol igual que todo lo demás.
        supportingText = hint?.let {
            { Text(it, style = MaterialTheme.typography.bodyMedium) }
        },
        keyboardOptions = KeyboardOptions(keyboardType = keyboard),
        singleLine = singleLine,
        isError = isError,
        enabled = enabled,
        trailingIcon = trailingIcon,
        visualTransformation = visualTransformation,
        // bodyLarge y no TextStyle.Default: lo que se teclea aquí son frases
        // de paso y coordenadas, no puede ir a 14 sp de fábrica.
        textStyle = if (mono) MonoStyle else MaterialTheme.typography.bodyLarge,
        shape = MaterialTheme.shapes.small,
        colors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = MaterialTheme.colorScheme.primary,
            focusedLabelColor = MaterialTheme.colorScheme.primary,
            cursorColor = MaterialTheme.colorScheme.secondaryContainer,
            unfocusedBorderColor = MaterialTheme.colorScheme.outline,
        ),
        modifier = modifier.fillMaxWidth().padding(vertical = Sp.hair),
    )
}

/**
 * Campo numérico que NO deja escribir basura y avisa del rango.
 *
 * Con `isError`, el supporting CAMBIA y dice el motivo (`errorText`): un
 * texto que solo se pone rojo, al sol, no existe.
 */
@Composable
fun NumberInput(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    range: String,
    modifier: Modifier = Modifier,
    decimals: Boolean = true,
    signed: Boolean = true,
    isError: Boolean = false,
    enabled: Boolean = true,
    errorText: String? = null,
) {
    TextInput(
        label = label,
        value = value,
        // El filtro es lógica de negocio (los límites del firmware) y no se
        // toca: deja pasar solo dígitos, y punto/menos según el campo. La
        // coma se convierte en punto: el teclado decimal en español solo
        // ofrece coma, y descartarla dejaba sin forma de escribir decimales.
        onChange = { raw ->
            val filtered = raw.replace(',', '.').filter { ch ->
                ch.isDigit() || (decimals && ch == '.') || (signed && ch == '-')
            }
            onChange(filtered)
        },
        hint = if (isError && errorText != null) errorText else range,
        keyboard = if (decimals) KeyboardType.Decimal else KeyboardType.Number,
        mono = true,
        isError = isError,
        enabled = enabled,
        modifier = modifier,
    )
}

/**
 * Velo de operación en curso. Bloquea la entrada consumiendo los eventos de
 * puntero — 1.3.1 no exporta un velo bloqueante, así que el Box a mano es la
 * implementación correcta, no una carencia.
 *
 * Aparece INSTANTÁNEO, sin fundido: un velo con fade deja pasar un segundo
 * toque durante la animación, y ese segundo toque escribe dos veces.
 *
 * CARGA FUNCIONAL, no cosmética: el FAB de la sección NO SE COMPONE mientras
 * `busy != null` (contrato de PrimaryAction). El FAB vive fuera del padding
 * del Scaffold y este velo no lo cubre — ocultarlo es la única barrera.
 *
 * Dos añadidos de campo, ambos puro UI:
 *   · Los segundos transcurridos en el texto: "esperando al nodo · 12 s" es
 *     información; un spinner mudo es una app colgada.
 *   · A los 5 s aparece "Cancelar" (si quien llama lo cablea): una escritura
 *     BLE colgada no puede convertir la app en un ladrillo hasta el timeout,
 *     con el técnico en la escalera.
 */
@Composable
fun BusyVeil(
    what: String?,
    progress: Float? = null,
    onCancel: (() -> Unit)? = null,
) {
    if (what == null) return
    var elapsedS by remember(what) { mutableStateOf(0L) }
    LaunchedEffect(what) {
        val start = System.currentTimeMillis()
        while (true) {
            delay(1000)
            elapsedS = (System.currentTimeMillis() - start) / 1000
        }
    }
    Box(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.scrim.copy(alpha = 0.60f))
            .pointerInput(Unit) {
                awaitPointerEventScope {
                    while (true) {
                        awaitPointerEvent().changes.forEach { it.consume() }
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Card(
            shape = MaterialTheme.shapes.large,
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                contentColor = MaterialTheme.colorScheme.onSurface,
            ),
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        ) {
            Column(
                Modifier.padding(Sp.l),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (progress != null) {
                        CircularProgressIndicator(
                            progress = { progress },
                            modifier = Modifier.size(22.dp),
                        )
                    } else {
                        CircularProgressIndicator(Modifier.size(22.dp))
                    }
                    Spacer(Modifier.width(Sp.m))
                    Text(
                        if (elapsedS >= 3) "$what · ${elapsedS} s" else what,
                        style = MaterialTheme.typography.bodyLarge,
                    )
                }
                if (onCancel != null && elapsedS >= 5) {
                    Spacer(Modifier.height(Sp.m))
                    FilledTonalButton(
                        onClick = onCancel,
                        modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
                    ) {
                        Text("Cancelar", style = MaterialTheme.typography.labelLarge)
                    }
                }
            }
        }
    }
}

@Composable
fun ThinDivider(modifier: Modifier = Modifier) {
    HorizontalDivider(
        modifier.padding(vertical = Sp.xs),
        // outlineVariant SIN alfa: el separador de antes (outline al 40 %)
        // medía 1,35:1 — no existía. Este mide 3,10:1 sobre la tarjeta.
        color = MaterialTheme.colorScheme.outlineVariant,
    )
}
