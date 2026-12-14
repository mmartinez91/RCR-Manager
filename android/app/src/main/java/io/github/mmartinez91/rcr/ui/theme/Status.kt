package io.github.mmartinez91.rcr.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

/**
 * Los colores de estado como sistema, no como dos `val` sueltos.
 *
 * Lo que había: `StatusOk` y `StatusBad`, dos colores fijos iguales en claro y
 * oscuro, y el verde ni llegaba a 3:1. Lo que hay: cuatro severidades, cada
 * una con su par fuerte (content/onContent: texto de estado, bordes, banda,
 * botón teñido) y su par pálido (container/onContainer: chips, avisos), con
 * valores POR TEMA y ratios computados.
 *
 * `danger` usa la misma familia que `error` del esquema, a propósito: peligro
 * solo hay uno, y un rojo "de la app" distinto del rojo "de Material" es la
 * clase de detalle que nadie decide y todos heredan.
 *
 * REGLA: prohibido comparar colores para deducir severidad. La severidad
 * viaja como [Severity], el color es su consecuencia, nunca al revés.
 */
enum class Severity { NEUTRAL, OK, WARN, DANGER }

/*
 * QUE SIGNIFICA CADA UNA, en toda la app (y en el panel web):
 *
 *   OK       funciona: en linea, emparejado, al dia, verificado
 *   WARN     pendiente o pide atencion: cambios sin subir, refresco
 *            retrasado, avisos del nodo, placa virgen, sin copia de la clave
 *   DANGER   fallo o alarma: alarma activa, sin conexion, nodo caido
 *   NEUTRAL  sin datos o solo informativo: sin instalar, sin red elegida,
 *            nodo sin emparejar
 *
 * Una cosa que esta PENDIENTE no es roja; una cosa SIN DATOS no es ambar.
 * La marca (naranja y azul) es acento y accion, nunca estado.
 */

/**
 * Nivel de salud de un nodo segun la plataforma (`level` de /api/overview),
 * con el mismo texto que el panel web (public/js/comun.js, NIVEL_SALUD).
 *
 * Una sola tabla: la pantalla Plataforma decia "warn" o "planned" en crudo y
 * pintaba igual una alarma que un nodo sin conexion, y el mapa ni miraba el
 * nivel: un nodo con una alarma abierta salia verde si llamaba a su hora.
 */
enum class NodeHealth(val label: String, val severity: Severity) {
    OK("Operativo", Severity.OK),
    DELAYED("Refresco retrasado", Severity.WARN),
    WARN("Aviso", Severity.WARN),
    ALARM("Alarma", Severity.DANGER),
    OFFLINE("Sin conexión", Severity.DANGER),
    PLANNED("Sin instalar", Severity.NEUTRAL),
    MAINTENANCE("En mantenimiento", Severity.NEUTRAL),
    UNKNOWN("Sin datos", Severity.NEUTRAL);

    companion object {
        fun of(level: String?): NodeHealth = when (level) {
            "ok" -> OK
            "delayed" -> DELAYED
            "warn" -> WARN
            "alarm" -> ALARM
            "offline" -> OFFLINE
            "planned" -> PLANNED
            "maintenance" -> MAINTENANCE
            else -> UNKNOWN
        }
    }
}

@Immutable
data class StatusColors(
    val okContent: Color, val okOnContent: Color,
    val okContainer: Color, val okOnContainer: Color,
    val warnContent: Color, val warnOnContent: Color,
    val warnContainer: Color, val warnOnContainer: Color,
    val dangerContent: Color, val dangerOnContent: Color,
    val dangerContainer: Color, val dangerOnContainer: Color,
    val neutralContent: Color, val neutralOnContent: Color,
    val neutralContainer: Color, val neutralOnContainer: Color,
) {
    /** El color fuerte: texto de estado, bordes, la banda del aviso. */
    fun content(s: Severity): Color = when (s) {
        Severity.OK -> okContent
        Severity.WARN -> warnContent
        Severity.DANGER -> dangerContent
        Severity.NEUTRAL -> neutralContent
    }

    /** Texto encima del color fuerte (botón teñido). */
    fun onContent(s: Severity): Color = when (s) {
        Severity.OK -> okOnContent
        Severity.WARN -> warnOnContent
        Severity.DANGER -> dangerOnContent
        Severity.NEUTRAL -> neutralOnContent
    }

    /** Relleno pálido: chips, NoticeCard. */
    fun container(s: Severity): Color = when (s) {
        Severity.OK -> okContainer
        Severity.WARN -> warnContainer
        Severity.DANGER -> dangerContainer
        Severity.NEUTRAL -> neutralContainer
    }

    /** Texto encima del relleno pálido. */
    fun onContainer(s: Severity): Color = when (s) {
        Severity.OK -> okOnContainer
        Severity.WARN -> warnOnContainer
        Severity.DANGER -> dangerOnContainer
        Severity.NEUTRAL -> neutralOnContainer
    }

    val ok: Color get() = okContent
    val danger: Color get() = dangerContent
}

/**
 * NEUTRAL usa los MISMOS hex que onSurfaceVariant / surface /
 * surfaceContainerHigh / onSurface del esquema de Color.kt. Si alguien cambia
 * uno de esos cuatro allí, tiene que cambiarlo aquí: están duplicados a
 * propósito para que StatusColors sea un valor inmutable construible sin
 * composición, y este comentario es el aviso.
 *
 * YA PASÓ UNA VEZ: al repintar la paleta a la identidad azul, Color.kt cambió
 * y esto no, así que los estados neutros seguían siendo los grises cálidos de
 * la paleta anterior sobre una interfaz fría. No fallaba ningún contraste
 * (8,34:1), y por eso no se vio: el síntoma era una fila neutra con un tinte
 * marrón que nadie sabía de dónde salía. Resincronizado con el azul.
 */
internal val LightStatusColors = StatusColors(
    okContent = Color(0xFF1E6B33), okOnContent = Color(0xFFFFFFFF),
    okContainer = Color(0xFFC2EEC6), okOnContainer = Color(0xFF04210C),
    warnContent = Color(0xFF7E5700), warnOnContent = Color(0xFFFFFFFF),
    warnContainer = Color(0xFFFFDF9C), warnOnContainer = Color(0xFF271A00),
    dangerContent = Color(0xFFB3261E), dangerOnContent = Color(0xFFFFFFFF),
    dangerContainer = Color(0xFFFFDAD6), dangerOnContainer = Color(0xFF410002),
    neutralContent = Color(0xFF405366), neutralOnContent = Color(0xFFEAF3FF),
    neutralContainer = Color(0xFFE8F0F8), neutralOnContainer = Color(0xFF172331),
)

internal val DarkStatusColors = StatusColors(
    okContent = Color(0xFF86D992), okOnContent = Color(0xFF00391A),
    okContainer = Color(0xFF00522A), okOnContainer = Color(0xFFA3F5B4),
    warnContent = Color(0xFFF0C048), warnOnContent = Color(0xFF3F2D00),
    warnContainer = Color(0xFF5E4300), warnOnContainer = Color(0xFFFFDF9C),
    dangerContent = Color(0xFFFFB4AB), dangerOnContent = Color(0xFF690005),
    dangerContainer = Color(0xFF93000A), dangerOnContainer = Color(0xFFFFDAD6),
    neutralContent = Color(0xFFD0DDE9), neutralOnContent = Color(0xFF0D2238),
    neutralContainer = Color(0xFF223A52), neutralOnContainer = Color(0xFFEAF3FF),
)

internal val LocalStatusColors = staticCompositionLocalOf { LightStatusColors }

/** `MaterialTheme.status.content(Severity.WARN)`: así se pide un color de estado. */
val MaterialTheme.status: StatusColors
    @Composable @ReadOnlyComposable get() = LocalStatusColors.current
