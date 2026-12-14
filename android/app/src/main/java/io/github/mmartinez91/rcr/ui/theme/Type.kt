package io.github.mmartinez91.rcr.ui.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/**
 * Los 15 estilos, construidos con `.copy()` sobre `Typography()` por defecto.
 *
 * POR QUÉ `.copy()` Y NO `TextStyle(...)`
 * El tema anterior construía sus cinco estilos con `TextStyle()` desde cero, y
 * eso tira a la basura el `lineHeight`, el `letterSpacing`, el `platformStyle`
 * y el `lineHeightStyle` que Material trae medidos. El resultado era texto
 * apretado con métricas de fábrica de Android 4. `.copy()` hereda todo y
 * declara solo lo que cambia.
 *
 * POR QUÉ ESTOS TAMAÑOS
 * La app se lee al sol, de pie, con el brillo al máximo. Regla dura: ningún
 * texto por debajo de 14 sp. `bodySmall` se sube a 14 (es el suelo) y
 * `labelSmall` queda declarado porque `Typography` exige los 15, con la
 * prohibición escrita.
 *
 * El anterior tema usaba dos estilos (bodyMedium/bodySmall, 2 sp de
 * diferencia, mismo peso) para el 76 % del texto: la app no tenía jerarquía,
 * tenía un tamaño con excepciones. Los papeles de cada estilo están en el
 * comentario de su línea; si un texto no sabe cuál es, esa es la conversación
 * que hay que tener, no inventar un `fontWeight` en el sitio de uso.
 */
private val base = Typography()

val AppTypography = Typography(
    displayLarge = base.displayLarge,                                            // 57sp — sin uso
    displayMedium = base.displayMedium,                                          // 45sp — sin uso
    displaySmall = base.displaySmall.copy(
        fontSize = 36.sp, lineHeight = 40.sp, fontWeight = FontWeight.Black,
    ),                                                                           // MetricTile LARGE
    headlineLarge = base.headlineLarge.copy(fontWeight = FontWeight.Bold),       // reservado (MonoCode parte de él)
    headlineMedium = base.headlineMedium.copy(
        fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.Bold,
    ),                                                                           // MetricTile MEDIUM
    headlineSmall = base.headlineSmall.copy(
        fontSize = 24.sp, lineHeight = 30.sp, fontWeight = FontWeight.Bold,
    ),                                                                           // título de HeroCard
    titleLarge = base.titleLarge.copy(fontWeight = FontWeight.Bold),             // 22sp — NoticeCard, barra superior, EmptyState
    titleMedium = base.titleMedium.copy(
        fontSize = 18.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold,
    ),                                                                           // título de SectionCard
    titleSmall = base.titleSmall.copy(
        fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold,
    ),                                                                           // pestañas, título de fila, etiqueta de MetricTile
    bodyLarge = base.bodyLarge.copy(fontSize = 17.sp, lineHeight = 26.sp),       // párrafos de consecuencia, valores de DataRow
    bodyMedium = base.bodyMedium.copy(fontSize = 15.sp, lineHeight = 22.sp),     // texto secundario, rangos de NumberInput
    bodySmall = base.bodySmall.copy(fontSize = 14.sp, lineHeight = 20.sp),       // suelo absoluto de la app
    labelLarge = base.labelLarge.copy(
        fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
    ),                                                                           // botones, chips, etiquetas del croquis
    labelMedium = base.labelMedium.copy(
        fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.SemiBold,
    ),                                                                           // barra inferior, rótulo de DataRow
    labelSmall = base.labelSmall,                                                // 11sp — declarado y PROHIBIDO usarlo
)
