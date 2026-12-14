package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.MetricRow
import io.github.mmartinez91.rcr.ui.components.MetricSize
import io.github.mmartinez91.rcr.ui.components.MetricTile
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

/**
 * COMO ESTA ORDENADO, Y POR QUE
 * De arriba abajo, por coste de no hacerlo. Primero lo que se pierde si se
 * cierra la app o se baja del monte —la sesion abierta que bloquea la radio
 * de un nodo, los cambios sin subir—, despues lo que hace falta para trabajar
 * —una red seleccionada—, y al final los numeros que solo son informacion.
 *
 * No es un resumen bonito: es una lista de pendientes. Una tarjeta que no
 * pide nada no deberia estar aqui, y si no hay nada que hacer, esta pantalla
 * lo dice en una linea y se queda callada.
 *
 * LO QUE CAMBIA EN EL REDISENO: esta pantalla tenia su propio `Aviso`
 * privado —tarjeta con banda de 4 dp, el mismo truco de IntrinsicSize.Min y
 * hasta el mismo comentario— que era una copia a mano de NoticeCard, con una
 * diferencia grave: recibia un `Color` en lugar de una `Severity`. Eso rompe
 * la regla dura del sistema (el color es consecuencia de la severidad, nunca
 * al reves) y ademas hacia que los avisos de aqui no se tinesen igual que los
 * del resto de la app. Borrada; ahora usa el componente comun.
 */
@Composable
fun HomeScreen(
    state: UiState,
    vm: AppViewModel,
    onGoTo: (Tab) -> Unit,
    onOpenNode: () -> Unit,
) = HomeScreenContent(
    state = state,
    onGoTo = onGoTo,
    onOpenNode = onOpenNode,
    onDisconnect = vm::disconnect,
    onSyncPlatform = vm::syncPlatform,
)

@Composable
internal fun HomeScreenContent(
    state: UiState,
    onGoTo: (Tab) -> Unit,
    onOpenNode: () -> Unit,
    onDisconnect: () -> Unit,
    onSyncPlatform: () -> Unit,
) {
    val red = state.activeNetwork
    val sinPosicion = state.saved.count { !it.hasPosition }

    // Lo que exige una accion, contado antes de pintar: si es cero, la
    // pantalla dice que esta todo hecho en lugar de ensenar cinco tarjetas
    // verdes que hay que leer para descubrir que no pasa nada.
    val avisos = listOfNotNull(
        state.connected?.let { "sesion" },
        if (state.pendingCount > 0) "pendientes" else null,
        // Sin red de despliegue NO es un pendiente: solo hace falta para dar
        // de alta placas nuevas, y se puede trabajar con nodos ya emparejados.
        if (red != null && !red.escrowed) "sincopia" else null,
        if (sinPosicion > 0) "sinposicion" else null,
        // El modo invitado NO se cuenta: no se pinta ninguna tarjeta por el, y
        // contarlo hacia que en invitado el resumen no dijera nunca "no hay
        // nada pendiente" aunque de verdad no lo hubiera.
    )

    ScreenList {

        // --- 1. Sesion abierta: lo mas caro de olvidar --------------------
        state.connected?.let { open ->
            item {
                NoticeCard(
                    title = "Sesión abierta con ${open.hello.role.short}-${open.hello.id}",
                    // Un enlace BLE vivo del que el tecnico se ha olvidado
                    // bloquea la radio del nodo y le hace creer que no esta
                    // configurando nada.
                    body = "Mientras este abierta, el nodo no atiende a nadie más. " +
                        open.transportLabel,
                    severity = Severity.OK,
                ) {
                    // El primario dentro de una NoticeCard se tine del estado
                    // de la tarjeta solo: eso es LocalSeverity, y es la razon
                    // de que aqui no haya ni un color escrito a mano.
                    ActionButton(
                        text = "Ir al nodo",
                        emphasis = ActionEmphasis.PRIMARY,
                        onClick = onOpenNode,
                    )
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(text = "Desconectar", onClick = onDisconnect)
                }
            }
        }

        // --- 2. Cambios sin subir ----------------------------------------
        if (state.pendingCount > 0) {
            item {
                NoticeCard(
                    title = "${state.pendingCount} cambio" +
                        (if (state.pendingCount == 1) "" else "s") + " sin subir",
                    // La plataforma proyecta los fuegos con SU copia de la
                    // posicion. Hasta que esto suba, sigue usando la vieja.
                    body = "Ya están escritos en los nodos, pero la plataforma todavía " +
                        "calcula la posición de los fuegos con los datos anteriores.",
                    // Pendiente, no fallo: ambar, como el contador de la barra.
                    severity = Severity.WARN,
                ) {
                    ActionButton(
                        text = if (state.platformLoggedIn) {
                            "Subir ahora"
                        } else {
                            "Hace falta entrar en la plataforma"
                        },
                        emphasis = ActionEmphasis.PRIMARY,
                        enabled = state.platformLoggedIn,
                    ) { onSyncPlatform() }
                }
            }
        }

        // --- 3. Red de despliegue ----------------------------------------
        if (red == null) {
            item {
                // Era un aviso ROJO, el mismo color que un nodo caido, y salia
                // siempre que el movil no guardaba ninguna frase de paso: con
                // la sesion abierta y la CAM-1 funcionando, la portada decia
                // que algo iba mal. Es informacion para cuando toque dar de
                // alta, no una averia.
                NoticeCard(
                    title = "Sin red de despliegue",
                    body = "Solo hace falta para dar de alta placas nuevas: de ella sale " +
                        "la clave de la malla. Los nodos ya emparejados se configuran " +
                        "igual sin ella.",
                    severity = Severity.NEUTRAL,
                ) {
                    ActionButton(
                        text = if (state.platformLoggedIn) {
                            "Elegir una red de la plataforma"
                        } else {
                            "Elegir o crear una red"
                        },
                    ) { onGoTo(Tab.NETWORKS) }
                }
            }
        } else {
            item {
                SectionCard(
                    title = "Desplegando en",
                    subtitle = "Las placas vírgenes que des de alta entrarán aquí.",
                ) {
                    DataRow(label = "Red", value = red.netName)
                    DataRow(label = "Huella", value = red.netId, mono = true)
                    MetricRow {
                        MetricTile(
                            value = red.deployedCount.toString(),
                            label = "Nodos en esta red",
                            size = MetricSize.MEDIUM,
                            modifier = Modifier.weight(1f),
                        )
                        MetricTile(
                            value = red.nextFreeId.toString(),
                            label = "Siguiente ID libre",
                            size = MetricSize.MEDIUM,
                            mono = true,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(
                        text = "Buscar nodos",
                        emphasis = ActionEmphasis.PRIMARY,
                    ) { onGoTo(Tab.NODES) }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(text = "Cambiar de red") { onGoTo(Tab.NETWORKS) }
                }
            }
            if (!red.escrowed) {
                item {
                    // Era un parrafo rojo pequeno dentro de la tarjeta de la
                    // red. Es un pendiente con consecuencia, o sea un aviso.
                    NoticeCard(
                        title = "Sin copia de la clave en la plataforma",
                        body = "Si pierdes este móvil, pierdes la frase de esta red: no " +
                            "podrás dar de alta más placas ni recalcular el código de un " +
                            "nodo.",
                        severity = Severity.WARN,
                    ) {
                        ActionButton(
                            text = "Guardar copia en la plataforma",
                            emphasis = ActionEmphasis.PRIMARY,
                        ) { onGoTo(Tab.NETWORKS) }
                    }
                }
            }
        }

        // --- 4. Nodos sin posicion ---------------------------------------
        if (sinPosicion > 0) {
            item {
                NoticeCard(
                    title = "$sinPosicion nodo" + (if (sinPosicion == 1) "" else "s") +
                        " sin posición conocida",
                    // Sin coordenadas no se puede triangular: el nodo detecta el
                    // fuego y la central no sabe desde donde lo esta viendo.
                    body = "Un nodo sin posición detecta el fuego igual, pero la central " +
                        "no puede situarlo: hacen falta las coordenadas del vértice para " +
                        "proyectar.",
                    severity = Severity.WARN,
                ) {
                    ActionButton(
                        text = "Ver en el mapa",
                        emphasis = ActionEmphasis.PRIMARY,
                    ) { onGoTo(Tab.MAP) }
                }
            }
        }

        // --- 5. Estado, sin exigir nada ----------------------------------
        item {
            SectionCard(
                title = "Resumen",
                subtitle = if (avisos.isEmpty()) {
                    "No hay nada pendiente."
                } else {
                    "Lo demás, para consultar."
                },
            ) {
                MetricRow {
                    MetricTile(
                        value = state.saved.size.toString(),
                        label = "Nodos emparejados",
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        value = state.networks.size.toString(),
                        label = "Redes en este móvil",
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                }
                // Con sesion, el cliente y el rol ya estan en la cabecera: la
                // fila los repetia debajo. Solo se pinta el modo invitado.
                if (!state.platformLoggedIn) {
                    Spacer(Modifier.height(Sp.xs))
                    DataRow(label = "Plataforma", value = "Modo invitado \u00b7 datos locales")
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(text = "Iniciar sesión en RCR") {
                        onGoTo(Tab.SETTINGS)
                    }
                }
            }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}

@ScreenPreview
@Composable
private fun HomeScreenPreview() {
    PreviewAppFrame(
        tab = Tab.HOME,
        title = "RCR",
        subtitle = "Ajuntament del Montseny · Técnico",
    ) {
        HomeScreenContent(
            state = PREVIEW_STATE,
            onGoTo = {},
            onOpenNode = {},
            onDisconnect = {},
            onSyncPlatform = {},
        )
    }
}
