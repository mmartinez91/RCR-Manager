package io.github.mmartinez91.rcr.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/**
 * Las cinco formas del tema. `RoundedCornerShape(...)` no aparece en ningún
 * otro fichero: antes cada `Card` repetía `RoundedCornerShape(14.dp)` a mano,
 * que es como un radio deja de ser una decisión y pasa a ser una costumbre.
 *
 *   extraSmall  chips de estado
 *   small       MetricTile, campos de texto, MonoBlock
 *   medium      todas las tarjetas
 *   large       diálogos, tarjeta del velo
 *   extraLarge  sin uso previsto; queda para hojas si algún día las hay
 */
val AppShapes = Shapes(
    extraSmall = RoundedCornerShape(4.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp),
)
