package io.github.mmartinez91.rcr.ui.theme

import androidx.compose.animation.core.CubicBezierEasing

/**
 * Los tokens de movimiento. Techo absoluto: 180 ms.
 *
 * La app se usa con prisa y con guantes: ninguna animación bloquea la entrada
 * ni transporta información. Si el técnico se la pierde mirando el poste, el
 * estado final cuenta la historia completa.
 *
 * No hay token "Slow": su único candidato era el deslizamiento entre pestañas,
 * y la puesta en marcha real es Estado↔Acciones una docena de veces seguidas —
 * medio segundo de espera por ciclo era exactamente lo que no se puede pagar.
 * Las pestañas van con fundido de `Fast`.
 */
object Motion {
    const val Fast = 120
    const val Normal = 180

    val EnterEasing = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1.0f)
    val ExitEasing = CubicBezierEasing(0.3f, 0.0f, 0.8f, 0.15f)
}
