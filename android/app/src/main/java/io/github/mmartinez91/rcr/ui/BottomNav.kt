package io.github.mmartinez91.rcr.ui

import io.github.mmartinez91.rcr.ui.theme.status
import io.github.mmartinez91.rcr.ui.theme.Severity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.BorderStroke
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Map
import androidx.compose.material.icons.filled.Sensors
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp

/**
 * Las cinco secciones de la app, en el orden en que salen en la barra.
 *
 * INICIO VA EN EL CENTRO, y no es sólo estética: es el destino al que se
 * vuelve, y el centro es el único sitio de una barra de cinco que se acierta
 * sin mirar. Esta app se usa de pie, con una mano, con guantes y a veces con
 * el sol de plano en la pantalla.
 *
 * El orden agrupa por distancia al hierro: a la izquierda lo que se mira
 * (dónde están las cosas, en qué red), a la derecha lo que se toca (los nodos)
 * y lo que casi nunca se toca (los ajustes).
 */
enum class Tab(
    val label: String,
    val icon: ImageVector,
) {
    MAP("Mapa", Icons.Filled.Map),
    NETWORKS("Redes", Icons.Filled.Hub),
    HOME("Inicio", Icons.Filled.Home),
    NODES("Nodos", Icons.Filled.Sensors),
    SETTINGS("Ajustes", Icons.Filled.Settings);

    val isCenter: Boolean get() = this == HOME
}

/**
 * La barra inferior.
 *
 * `badge` marca la sección que tiene algo esperando: cambios sin subir, o
 * nodos vistos por el aire sin emparejar. El caso real que resuelve es el
 * técnico que baja del monte con seis posiciones en la cola y se le olvida:
 * el número tiene que estar donde ya está mirando.
 */
@Composable
fun BottomNav(
    current: Tab,
    onSelect: (Tab) -> Unit,
    pendingCount: Int,
    nodeCount: Int,
    enabled: Boolean,
) {
    NavigationBar(
        // surfaceContainer explicito y elevacion 0: la elevacion tonal tineba
        // la barra con surfaceTint, que al no estar declarado era el MORADO
        // del baseline de Material. El escalon de superficie ya la separa.
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Tab.entries.forEach { tab ->
            val selected = tab == current
            val badge = when (tab) {
                Tab.SETTINGS -> pendingCount
                Tab.NODES -> nodeCount
                else -> 0
            }
            NavigationBarItem(
                selected = selected,
                // Deshabilitada entera mientras hay una operación en curso: la
                // barra vive FUERA del velo de "ocupado", así que el velo no la
                // tapa, y cambiar de sección en medio de una escritura por BLE
                // dejaba la app velada con un texto que ya no era verdad.
                enabled = enabled,
                onClick = { onSelect(tab) },
                icon = {
                    val ic: @Composable () -> Unit = {
                        if (tab.isCenter) {
                            // Inicio destacado: un círculo relleno. Con cinco
                            // iconos monocromos iguales, el del centro deja de
                            // ser un ancla y hay que leer las etiquetas.
                            Surface(
                                shape = CircleShape,
                                color = if (selected) {
                                    MaterialTheme.colorScheme.secondaryContainer
                                } else {
                                    MaterialTheme.colorScheme.surfaceContainerHighest
                                },
                                // Borde en primary cuando NO esta elegido: el
                                // relleno palido de antes desaparecia al sol y
                                // el ancla del centro dejaba de serlo.
                                border = if (selected) null else BorderStroke(
                                    2.dp,
                                    MaterialTheme.colorScheme.secondary,
                                ),
                                modifier = Modifier.size(40.dp),
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        tab.icon,
                                        contentDescription = tab.label,
                                        tint = if (selected) {
                                            MaterialTheme.colorScheme.onSecondaryContainer
                                        } else {
                                            MaterialTheme.colorScheme.secondary
                                        },
                                    )
                                }
                            }
                        } else {
                            Icon(tab.icon, contentDescription = tab.label)
                        }
                    }
                    if (badge > 0) {
                        BadgedBox(
                            badge = {
                                Badge(
                                    containerColor = MaterialTheme.status.container(Severity.WARN),
                                    contentColor = MaterialTheme.status.onContainer(Severity.WARN),
                                ) { Text("$badge") }
                            },
                        ) { ic() }
                    } else {
                        ic()
                    }
                },
                label = { Text(tab.label) },
                colors = NavigationBarItemDefaults.colors(
                    selectedIconColor = MaterialTheme.colorScheme.secondary,
                    selectedTextColor = MaterialTheme.colorScheme.secondary,
                    unselectedIconColor = MaterialTheme.colorScheme.secondary,
                    indicatorColor = if (tab.isCenter) {
                        // TRANSPARENTE: el circulo de Inicio ya es el
                        // indicador. Dos formas concentricas (pildora +
                        // circulo) se leen como un error de dibujo. Con la
                        // elevacion tonal a 0 ya no hay tinte que tapar, pero
                        // la pildora del componente seguiria pintandose.
                        Color.Transparent
                    } else {
                        MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.22f)
                    },
                ),
            )
        }
    }
}
