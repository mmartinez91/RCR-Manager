package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import io.github.mmartinez91.rcr.ui.theme.AppShapes
import io.github.mmartinez91.rcr.ui.theme.AppTypography
import io.github.mmartinez91.rcr.ui.theme.DarkScheme
import io.github.mmartinez91.rcr.ui.theme.DarkStatusColors
import io.github.mmartinez91.rcr.ui.theme.LightScheme
import io.github.mmartinez91.rcr.ui.theme.LightStatusColors
import io.github.mmartinez91.rcr.ui.theme.LocalStatusColors
import io.github.mmartinez91.rcr.ui.theme.status

/**
 * El tema de la app. Los tokens viven en `ui/theme/` (Color, Type, Shape,
 * Spacing, Motion, Status); aquí solo se montan.
 *
 * Lo que este fichero YA NO tiene, y por qué:
 *   · La paleta de 13 roles: los 23 que faltaban caían en el "baseline"
 *     morado de Material — los diálogos lavanda y el velo de la barra no
 *     eran de nadie, eran el default de otra marca. Ahora los 36 están en
 *     theme/Color.kt.
 *   · La Typography de 5 estilos hechos con TextStyle() a pelo, que tiraba
 *     las métricas de línea de Material. Ahora los 15, con .copy(), en
 *     theme/Type.kt.
 *   · StatusOk/StatusBad como `val Color` fijos: un solo valor para claro y
 *     oscuro, y el verde no llegaba a 3:1. Ahora son getters que leen el
 *     sistema de estado del tema (theme/Status.kt) y quedan como puente de
 *     compatibilidad para el código que aún no pide `severity`.
 */
@Composable
fun RcrTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    // La marca es parte de la orientación operativa: azul para navegación,
    // naranja para acción y amarillo para microacentos. Material You queda
    // desactivado para que el wallpaper del técnico no sustituya esa
    // semántica ni haga que login y aplicación parezcan productos distintos.
    val scheme = if (dark) DarkScheme else LightScheme
    CompositionLocalProvider(
        LocalStatusColors provides if (dark) DarkStatusColors else LightStatusColors,
    ) {
        MaterialTheme(
            colorScheme = scheme,
            typography = AppTypography,
            shapes = AppShapes,
            content = content,
        )
    }
}

/**
 * Puente de compatibilidad. El destino es `severity =` en los componentes;
 * mientras un sitio siga pasando un color, que al menos sea el del tema
 * activo y no un hex fijo que ignora el modo oscuro.
 */
val StatusOk: Color
    @Composable @ReadOnlyComposable get() = MaterialTheme.status.ok

val StatusBad: Color
    @Composable @ReadOnlyComposable get() = MaterialTheme.status.danger

/**
 * Monoespaciada para lo que se compara carácter a carácter: MAC, huellas,
 * coordenadas, IDs. Deriva de bodyLarge para heredar sus métricas de línea.
 */
val MonoStyle: TextStyle
    @Composable @ReadOnlyComposable
    get() = MaterialTheme.typography.bodyLarge.copy(
        fontFamily = FontFamily.Monospace,
        fontSize = 16.sp,
    )

/**
 * SOLO para el código de emparejamiento (MonoBlock): la pantalla existe para
 * transcribirlo a mano, y el 0/O y el 1/l de una proporcional son el error
 * que deja placas inalcanzables. 32 sp con tracking para contar grupos.
 */
val MonoCode: TextStyle
    @Composable @ReadOnlyComposable
    get() = MaterialTheme.typography.headlineLarge.copy(
        fontFamily = FontFamily.Monospace,
        fontSize = 32.sp,
        lineHeight = 44.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 0.12.em,
    )
