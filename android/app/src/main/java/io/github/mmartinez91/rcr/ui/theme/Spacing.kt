package io.github.mmartinez91.rcr.ui.theme

import androidx.compose.ui.unit.dp

/**
 * La escala de espaciado, en rejilla de 4 dp.
 *
 * Antes la app usaba 4/6/8/12/14 dp a ojo, sitio por sitio. Un espaciado que
 * no se nombra no se puede revisar: "¿esto va a `s` o a `m`?" es una pregunta
 * con respuesta; "¿esto va a 10 o a 12?" es una moneda al aire.
 *
 * LOS DOS MÍNIMOS TÁCTILES SON DISTINTOS A PROPÓSITO:
 *   touchMin (48)    el mínimo universal de Android, para todo lo tocable.
 *   touchWrite (56)  para lo que ESCRIBE en un nodo o confirma algo. Con
 *                    guantes de trabajo, 48 dp se falla; lo que tiene
 *                    consecuencias en el hierro merece el dedo entero.
 * No existe ningún "touchMinSoft" ni excepción por debajo de 48: donde un
 * control no cabe, se cambia el diseño, no el mínimo.
 */
object Sp {
    val hair = 4.dp
    val xs = 8.dp
    val s = 12.dp
    val m = 16.dp
    val l = 24.dp
    val xl = 32.dp
    val xxl = 48.dp

    /** Margen lateral de pantalla. Vive SOLO en ScreenList. */
    val gutter = 16.dp

    /** Interior de tarjeta. */
    val cardPadding = 16.dp

    /** Entre tarjetas de una lista. */
    val cardGap = 12.dp

    /** Padding inferior de listas con FAB, para que la última fila se lea. */
    val listBottom = 96.dp

    val iconSm = 18.dp
    val icon = 24.dp
    val iconLg = 48.dp

    /** Mínimo táctil universal. */
    val touchMin = 48.dp

    /** Mínimo para lo que escribe en un nodo o confirma una operación. */
    val touchWrite = 56.dp
}
