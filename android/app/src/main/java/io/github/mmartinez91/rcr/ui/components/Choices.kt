package io.github.mmartinez91.rcr.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.InputChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.ui.theme.Sp

/**
 * Grupo de opciones de un conjunto CERRADO: el nodo solo acepta tres
 * potencias, tres cadencias, tres contrastes. Si el nodo no lo admite, la app
 * no lo ofrece (los valores son los que giran en el menú del OLED).
 *
 * Dos formas, y el reparto es una regla, no un gusto:
 *
 *   [SegmentedChoice]  2..4 opciones de etiqueta corta. Un solo control que
 *                      se anuncia como "uno de N", 56 dp de alto.
 *   [ChipChoice]       lo demás. FlowRow: TODAS las opciones visibles a la
 *                      vez, envueltas en líneas. Nunca un carrusel horizontal
 *                      — dentro de una lista vertical convierte toques de
 *                      guante en desplazamientos, y un 14 dBm marcado sin
 *                      querer aparece semanas después como un enlace que va
 *                      y viene.
 *
 * [ChoiceRow] (en Components.kt) aplica el reparto por dentro para que los
 * once sitios de uso existentes no cambien ni una línea.
 */
@Composable
fun <T> SegmentedChoice(
    label: String,
    options: List<T>,
    selected: T,
    labelOf: (T) -> String,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    supporting: String? = null,
    enabled: Boolean = true,
) {
    Column(modifier.fillMaxWidth().padding(vertical = Sp.hair)) {
        Text(
            label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        SingleChoiceSegmentedButtonRow(
            Modifier
                .fillMaxWidth()
                .padding(top = Sp.hair)
                // touchWrite y no touchMin: estos grupos fijan potencia, TTL y
                // gestos — valores que se ESCRIBEN en el nodo.
                .height(Sp.touchWrite),
        ) {
            options.forEachIndexed { i, option ->
                SegmentedButton(
                    selected = option == selected,
                    onClick = { onSelect(option) },
                    // shape es obligatorio y sin default en la firma de M3.
                    shape = SegmentedButtonDefaults.itemShape(index = i, count = options.size),
                    enabled = enabled,
                    // Sin icono de check: con 3-4 segmentos estrechos roba
                    // sitio a la etiqueta, y el relleno ya dice cuál está.
                    icon = {},
                    label = {
                        Text(
                            labelOf(option),
                            style = MaterialTheme.typography.labelLarge,
                            maxLines = 1,
                        )
                    },
                )
            }
        }
        if (supporting != null) {
            Text(
                supporting,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = Sp.hair),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)   // FlowRow
@Composable
fun <T> ChipChoice(
    label: String,
    options: List<T>,
    selected: T,
    labelOf: (T) -> String,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    supporting: String? = null,
    enabled: Boolean = true,
) {
    Column(modifier.fillMaxWidth().padding(vertical = Sp.hair)) {
        Text(
            label,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(Sp.s),
            verticalArrangement = Arrangement.spacedBy(Sp.s),
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = Sp.hair)
                .selectableGroup(),
        ) {
            options.forEach { option ->
                InputChip(
                    selected = option == selected,
                    onClick = { onSelect(option) },
                    label = {
                        Text(labelOf(option), style = MaterialTheme.typography.labelLarge)
                    },
                    enabled = enabled,
                    modifier = Modifier.heightIn(min = Sp.touchMin),
                )
            }
        }
        if (supporting != null) {
            Text(
                supporting,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = Sp.hair),
            )
        }
    }
}
