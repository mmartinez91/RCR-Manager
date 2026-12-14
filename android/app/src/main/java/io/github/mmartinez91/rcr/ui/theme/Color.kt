package io.github.mmartinez91.rcr.ui.theme

import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.ui.graphics.Color

/**
 * Paleta de RCR.
 *
 * Azul y naranja coinciden con el icono de la app. El amarillo se reserva a
 * microacentos: nunca sustituye al naranja como llamada a la acción.
 */
val RcrBlue = Color(0xFF3F7CC0)
val RcrBlueDeep = Color(0xFF174A7E)
val RcrBlueLight = Color(0xFF9DCEFF)
val RcrOrange = Color(0xFFF5A623)
val RcrYellow = Color(0xFFFFD447)
val RcrInk = Color(0xFF172331)

/** Superficies propias del acceso; no dependen del fondo de pantalla. */
val RcrLoginBackgroundLight = Color(0xFFEAF3FF)
val RcrLoginBackgroundDark = Color(0xFF0D2238)
val RcrLoginPanelLight = Color(0xFFFFFCF5)
val RcrLoginPanelDark = Color(0xFF172B40)

/**
 * Los 36 roles Material 3 derivados de la identidad del login.
 *
 * El fondo azul y las superficies marfil separan con claridad página y
 * widget. El azul gobierna navegación y selección, el naranja las acciones
 * principales y el amarillo sólo detalles pequeños. Todos los roles se
 * declaran para impedir que aparezcan los morados del tema Material base.
 */
internal val LightScheme = lightColorScheme(
    primary = RcrBlueDeep,
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFFD6E9FF),
    onPrimaryContainer = Color(0xFF082C4F),
    inversePrimary = RcrBlueLight,
    secondary = Color(0xFF955700),
    onSecondary = Color(0xFFFFFFFF),
    secondaryContainer = RcrOrange,
    onSecondaryContainer = RcrInk,
    tertiary = Color(0xFF705C00),
    onTertiary = Color(0xFFFFFFFF),
    tertiaryContainer = RcrYellow,
    onTertiaryContainer = RcrInk,
    background = RcrLoginBackgroundLight,
    onBackground = RcrInk,
    surface = RcrLoginBackgroundLight,
    onSurface = RcrInk,
    surfaceVariant = Color(0xFFDFE8F2),
    onSurfaceVariant = Color(0xFF405366),
    surfaceTint = RcrBlueDeep,
    inverseSurface = RcrInk,
    inverseOnSurface = Color(0xFFF4F8FC),
    error = Color(0xFFB3261E),
    onError = Color(0xFFFFFFFF),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
    outline = Color(0xFF617589),
    outlineVariant = Color(0xFFABC0D4),
    scrim = Color(0xFF000000),
    surfaceBright = Color(0xFFF8FBFF),
    surfaceDim = Color(0xFFCDD9E5),
    surfaceContainerLowest = Color(0xFFFFFFFF),
    surfaceContainerLow = RcrLoginPanelLight,
    surfaceContainer = Color(0xFFF4F8FC),
    surfaceContainerHigh = Color(0xFFE8F0F8),
    surfaceContainerHighest = Color(0xFFDCE7F1),
)

internal val DarkScheme = darkColorScheme(
    primary = RcrBlueLight,
    onPrimary = Color(0xFF082B4B),
    primaryContainer = RcrBlueDeep,
    onPrimaryContainer = Color(0xFFEAF3FF),
    inversePrimary = RcrBlueDeep,
    secondary = Color(0xFFFFBA55),
    onSecondary = Color(0xFF432C00),
    secondaryContainer = RcrOrange,
    onSecondaryContainer = RcrInk,
    tertiary = RcrYellow,
    onTertiary = Color(0xFF3B3000),
    tertiaryContainer = Color(0xFF5A4800),
    onTertiaryContainer = Color(0xFFFFE999),
    background = RcrLoginBackgroundDark,
    onBackground = Color(0xFFEAF3FF),
    surface = RcrLoginBackgroundDark,
    onSurface = Color(0xFFEAF3FF),
    surfaceVariant = Color(0xFF31485F),
    onSurfaceVariant = Color(0xFFD0DDE9),
    surfaceTint = RcrBlueLight,
    inverseSurface = Color(0xFFEAF3FF),
    inverseOnSurface = RcrInk,
    error = Color(0xFFFFB4AB),
    onError = Color(0xFF690005),
    errorContainer = Color(0xFF93000A),
    onErrorContainer = Color(0xFFFFDAD6),
    outline = Color(0xFF8EA6BC),
    outlineVariant = Color(0xFF526B83),
    scrim = Color(0xFF000000),
    surfaceBright = Color(0xFF2B455E),
    surfaceDim = Color(0xFF091A2B),
    surfaceContainerLowest = Color(0xFF071522),
    surfaceContainerLow = RcrLoginPanelDark,
    surfaceContainer = Color(0xFF1B3249),
    surfaceContainerHigh = Color(0xFF223A52),
    surfaceContainerHighest = Color(0xFF2A435B),
)
