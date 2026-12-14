package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.core.EnrollCode
import io.github.mmartinez91.rcr.core.EnrollRequest
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.FullScreenPane
import io.github.mmartinez91.rcr.ui.components.MonoBlock
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

/**
 * El alta de una placa virgen.
 *
 * TRES COSAS QUE NO SE PUEDEN DESHACER, y por eso esta pantalla es como es:
 *
 * 1. El ID viaja en cada trama como originId. Dos nodos con el mismo ID no dan
 *    error: la central mezcla la telemetria de dos postes como si fuera uno.
 *
 * 2. El enrolamiento es ATOMICO en el firmware: no aplica nada si un campo
 *    falla, y una vez aplicado no hay marcha atras por este canal. Por eso se
 *    valida aqui, campo a campo, en lugar de dejar que el nodo conteste un
 *    unico `invalid` sin decir que falla.
 *
 * 3. El nodo se reinicia justo despues de contestar, y en la respuesta viene
 *    el codigo de emparejamiento nuevo. Si nadie lo guarda, la placa solo se
 *    recupera por el puerto serie. De ahi la pantalla que no deja seguir.
 */
@Composable
fun EnrollScreen(state: UiState, vm: AppViewModel) {
    val board = state.virginBoard
    val red = state.activeNetwork

    var code by remember { mutableStateOf("") }
    var nodeId by remember(red?.id) { mutableStateOf((red?.nextFreeId ?: 1).toString()) }
    var role by remember { mutableStateOf(Role.CAMERA) }
    var cameras by remember { mutableStateOf("1") }

    val idNum = nodeId.toIntOrNull() ?: 0
    val camNum = cameras.toIntOrNull() ?: 0

    // La misma validacion que aplica el firmware, con el motivo desglosado.
    val req = EnrollRequest(
        code = code,
        netName = red?.netName ?: "",
        // La frase no se ensena ni se pasa por aqui: la pone el ViewModel
        // desde el llavero en el momento de enviar.
        passphrase = "0".repeat(MIN_PASS_FOR_CHECK),
        nodeId = idNum,
        role = role,
        cameras = camNum,
    )
    val problemas = req.validate().filter { it.campo != "frase de paso" }
    val repetido = red != null && idNum in red.usedIds

    ScreenList(hasFab = false) {
        if (red == null) {
            item {
                NoticeCard(
                    title = "Sin red de destino",
                    body = "Hace falta una red antes de dar de alta ninguna placa: es de " +
                        "donde sale la clave de la malla. Vuelve a Redes y elige o crea una.",
                    severity = Severity.DANGER,
                )
            }
        }

        item {
            SectionCard(
                title = "Placa sin inicializar",
                subtitle = "No tiene red, ni rol, ni identidad. Solo admite el alta.",
            ) {
                DataRow(label = "Enlace", value = board?.transportLabel ?: "\u2014")
                DataRow(
                    label = "MAC",
                    value = board?.mac?.ifEmpty { "\u2014" } ?: "\u2014",
                    mono = true,
                )
                DataRow(label = "Firmware", value = board?.fw?.ifEmpty { "\u2014" } ?: "\u2014")
            }
        }

        if (red != null) {
            item {
                SectionCard(
                    title = "Red de destino",
                    subtitle = "Se volcará esta red en la placa.",
                ) {
                    DataRow(label = "Red", value = red.netName)
                    DataRow(label = "Huella", value = red.netId, mono = true)
                }
            }
        }

        item {
            SectionCard(
                title = "Código de alta",
                subtitle = "Leelo en la pantalla del propio nodo.",
            ) {
                TextInput(
                    label = "Código",
                    value = code,
                    // Se normaliza a lo que el nodo espera exactamente: el
                    // firmware compara byte a byte, sin normalizar nada, asi
                    // que en minusculas NO vale.
                    onChange = { code = EnrollCode.format(it) },
                    hint = "XXXX-XXXX-XXXX-XXXX",
                    mono = true,
                    isError = code.isNotEmpty() && !EnrollCode.complete(code),
                )
                DataRow(
                    label = "Cinco intentos y se bloquea",
                    value = "5 minutos de espera",
                    supporting = "El bloqueo afecta también al código correcto: no vale " +
                        "insistir.",
                    severity = Severity.WARN,
                )
            }
        }

        item {
            SectionCard(
                title = "Identidad del nodo",
                subtitle = "Esto es lo que no se puede corregir sin subir al poste.",
            ) {
                NumberInput(
                    label = "ID del nodo",
                    value = nodeId,
                    onChange = { nodeId = it },
                    range = "1..65534" + if (red != null) " \u00b7 libre: ${red.nextFreeId}" else "",
                    decimals = false,
                    signed = false,
                    isError = idNum !in 1..65534 || repetido,
                )
                Spacer(Modifier.height(Sp.hair))
                ChoiceRow(
                    label = "Rol",
                    options = listOf(Role.CAMERA, Role.REPEATER, Role.ROUTER),
                    selected = role,
                    labelOf = { it.label },
                    onSelect = {
                        role = it
                        // Un repetidor con camaras configuradas no tiene
                        // sentido, y una camara con cero no vigila nada.
                        cameras = if (it == Role.CAMERA) "1" else "0"
                    },
                )
                if (role == Role.CAMERA) {
                    NumberInput(
                        label = "Cámaras",
                        value = cameras,
                        onChange = { cameras = it },
                        range = "1..${EnrollRequest.MAX_CAMERAS}",
                        decimals = false,
                        signed = false,
                        isError = camNum !in 1..EnrollRequest.MAX_CAMERAS,
                    )
                }
            }
        }

        if (repetido) {
            item {
                // Dos nodos con el mismo ID no dan error: los dos contestan al
                // mismo destino y la central ve telemetria alternada de dos
                // postes como si fuera uno.
                NoticeCard(
                    title = "El ID $idNum ya está usado",
                    body = "Esta cogido en \"${red?.netName}\". Dos nodos con el mismo ID " +
                        "hacen que la central mezcle la telemetria de los dos postes sin " +
                        "dar ningún error. El siguiente libre es el ${red?.nextFreeId}.",
                    severity = Severity.DANGER,
                )
            }
        }

        if (problemas.isNotEmpty() && code.isNotEmpty()) {
            item {
                NoticeCard(
                    title = if (problemas.size == 1) "Falta un dato" else "Faltan datos",
                    body = problemas.joinToString("\n") { "\u00b7 ${it.campo}: ${it.porQue}" },
                    severity = Severity.WARN,
                )
            }
        }

        item {
            ActionButton(
                text = "Dar de alta como ${role.short}-$idNum",
                emphasis = ActionEmphasis.PRIMARY,
                enabled = red != null && problemas.isEmpty() && !repetido,
            ) { vm.enrollVirgin(code, idNum, role, camNum) }
        }
        item {
            DataRow(
                label = "El nodo se reiniciara al terminar",
                value = "La desconexión que verás después no es un fallo",
            )
        }
        item {
            ActionButton(text = "Cancelar y desconectar") { vm.disconnect() }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}

/**
 * Longitud de relleno para validar sin la frase real.
 *
 * `validate()` comprueba tambien la frase de paso, y aqui no la tenemos (vive
 * en el llavero y la pone el ViewModel al enviar). Se rellena con una valida y
 * su problema se filtra: asi los demas campos se validan de verdad en lugar de
 * quedar tapados por un error de un campo que la pantalla ni ensena.
 */
private const val MIN_PASS_FOR_CHECK = 8

/**
 * La pantalla que no deja seguir hasta que el codigo esta anotado.
 *
 * POR QUE ES BLOQUEANTE Y NO UN AVISO
 * El nodo ya se esta reiniciando. Este codigo es lo unico que permite volver a
 * entrar: sin el, la placa solo se recupera por el puerto serie o con otro
 * reset de fabrica, y las dos cosas significan volver al poste. Un aviso que
 * se descarta tocando la pantalla no es suficiente para algo que se paga asi.
 *
 * Se guarda en el llavero antes de ensenarlo, y aun asi se ensena: el llavero
 * de un movil se puede perder con el movil.
 *
 * DOS PIEZAS DEL SISTEMA QUE EXISTEN POR ESTA PANTALLA Y AHORA SI SE USAN:
 *   · FullScreenPane deja el pie FUERA del scroll. El interruptor "he anotado
 *     el codigo" y el boton de continuar no pueden quedar bajo el pliegue en
 *     la unica pantalla de la que no se puede salir.
 *   · MonoBlock pinta el codigo a 32 sp monoespaciado. Se transcribe A MANO
 *     desde el movil a una libreta: en proporcional, 0/O y 1/l son el error
 *     que deja una placa inalcanzable. Y NO lleva boton de copiar, a
 *     proposito: este codigo en el portapapeles es una clave en el
 *     portapapeles.
 */
@Composable
fun PairingSavedScreen(state: UiState, vm: AppViewModel) {
    val p = state.freshPairing ?: return
    var confirmed by remember { mutableStateOf(false) }

    FullScreenPane(
        title = "Alta completada",
        subtitle = "Apunta el código antes de continuar.",
        footer = {
            SwitchRow(
                label = "He anotado el código",
                checked = confirmed,
                onChange = { confirmed = it },
            )
            Spacer(Modifier.height(Sp.xs))
            ActionButton(
                text = "Continuar",
                emphasis = ActionEmphasis.PRIMARY,
                enabled = confirmed,
            ) { vm.acknowledgePairing() }
        },
    ) {
        MonoBlock(text = p.pairingCode, caption = "CODIGO DE EMPAREJAMIENTO")
        Spacer(Modifier.height(Sp.m))
        NoticeCard(
            title = if (p.saved) "Guardado en este móvil" else "NO se ha podido guardar",
            body = if (p.saved) {
                "Aun así, anotalo: el llavero de un móvil se pierde con el móvil. Este " +
                    "código sale de la frase de paso de la red, así que también se puede " +
                    "recalcular mientras tengas esa frase."
            } else {
                "Anotalo AHORA o perderas el acceso al nodo. Se puede recalcular desde la " +
                    "frase de paso de la red, pero solo si conservas esa frase."
            },
            severity = if (p.saved) Severity.OK else Severity.DANGER,
        )
        Spacer(Modifier.height(Sp.m))
        DataRow(label = "Nodo", value = "${p.role.short}-${p.nodeId}", mono = true)
        DataRow(label = "Red", value = p.netName)
        DataRow(label = "Huella de red", value = p.netId, mono = true)
    }
}
