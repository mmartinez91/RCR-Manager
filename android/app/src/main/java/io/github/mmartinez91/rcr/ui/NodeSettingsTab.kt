package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.core.MeshInfo
import io.github.mmartinez91.rcr.core.NodeSettings
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.core.Status
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.ConfirmSpec
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.DestructiveButton
import io.github.mmartinez91.rcr.ui.components.EmptyState
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel
import org.json.JSONObject

@Composable
internal fun SettingsTab(
    settings: NodeSettings?,
    mesh: MeshInfo?,
    status: Status?,
    vm: AppViewModel,
) {
    val s = settings ?: run {
        ScreenList(hasFab = false) {
            item {
                EmptyState(
                    icon = Icons.Filled.Hub,
                    title = "Sin ajustes",
                    body = "El nodo todavía no ha devuelto su configuración. Prueba a " +
                        "releer desde la pestana Estado.",
                )
            }
        }
        return
    }

    var name by remember(s) { mutableStateOf(s.name) }
    var power by remember(s) { mutableStateOf(s.txPowerDbm) }
    var ttl by remember(s) { mutableStateOf(s.ttl) }
    var lbt by remember(s) { mutableStateOf(s.lbt) }
    var hello by remember(s) { mutableStateOf(s.helloMs) }
    var telem by remember(s) { mutableStateOf(s.telemMs) }
    var rotate by remember(s) { mutableStateOf(s.rotateMs) }
    var contrast by remember(s) { mutableStateOf(s.contrast) }
    var gesture by remember(s) { mutableStateOf(s.gestShortMs) }
    var pairGesture by remember(s) { mutableStateOf(s.gestPairMs) }
    var role by remember(s) { mutableStateOf(s.role) }
    var cameras by remember(s) { mutableStateOf(s.cameras) }
    // La frase de paso NO se guarda en ningun sitio: vive en este estado de
    // pantalla mientras se teclea y se borra en cuanto se manda.
    var netName by remember(mesh) { mutableStateOf(mesh?.netName.orEmpty()) }
    var netPass by remember { mutableStateOf("") }
    var netEcho by remember { mutableStateOf("") }
    var ble by remember(s) { mutableStateOf(s.bleOn) }

    // Solo se manda lo tocado, asi que si no se ha tocado nada no hay nada que
    // mandar: antes el boton estaba siempre vivo y una pulsacion de mas
    // escribia un objeto vacio para que el nodo contestara "0 aplicados".
    val hayCambios = name != s.name || power != s.txPowerDbm || ttl != s.ttl ||
        lbt != s.lbt || hello != s.helloMs || telem != s.telemMs ||
        rotate != s.rotateMs || contrast != s.contrast ||
        gesture != s.gestShortMs || pairGesture != s.gestPairMs || ble != s.bleOn

    ScreenList(hasFab = false) {
        item {
            SectionCard(title = "Identidad") {
                DataRow(
                    label = "ID del nodo",
                    value = "${s.nodeId}",
                    mono = true,
                    supporting = "Identifica al nodo en cada mensaje de radio. Cambiarlo invalida " +
                        "el código de emparejamiento de este móvil, así que se hace desde " +
                        "el menú del nodo, con la placa delante.",
                )
                TextInput("Nombre local", name, { name = it.take(15) },
                    hint = "Máximo 15. No viaja por LoRa, solo se ve aquí y en el OLED.")
            }
        }
        item {
            SectionCard(
                title = "Tipo de nodo",
                subtitle = "Se guarda en el nodo y se aplica al reiniciar; no exige reflashear.",
            ) {
                // El rol EFECTIVO sale de status; el de settings es el
                // guardado. En firmwares donde el rol viene de una macro de
                // compilacion los dos no coinciden, y hasta ahora la pantalla
                // ensenaba el guardado como si mandara: se elegia "Repetidor",
                // se aplicaba, y el nodo seguia siendo lo que era sin decir
                // nada. No se cambia el valor por defecto del selector (ese
                // sigue siendo el guardado, que es lo que se escribe): se
                // ensena la discrepancia.
                // s.role vale -1 cuando ESTE FIRMWARE NO EXPONE el rol en
                // settings (Model.kt:228), que no es lo mismo que exponer un rol
                // distinto. Sin el >= 0, en esos firmwares el aviso saltaba
                // SIEMPRE y ademas decia "Sin inicializar" (Role.of(-1) = UNSET):
                // un problema fabricado a partir de la ausencia de un dato.
                if (status != null && s.role >= 0 && status.role.code != s.role) {
                    NoticeCard(
                        title = "El nodo dice ser ${status.role.label}",
                        body = "Pero en sus ajustes guardados pone " +
                            "${Role.of(s.role).label}. Manda lo que dice el nodo. Si al " +
                            "aplicar un rol nuevo esto no cambia, ese firmware lleva el " +
                            "rol fijado en compilacion y hay que reflashear.",
                        severity = Severity.WARN,
                    )
                    Spacer(Modifier.height(Sp.xs))
                }
                ChoiceRow(
                    "Rol",
                    listOf(Role.CAMERA.code, Role.REPEATER.code, Role.ROUTER.code),
                    role,
                    { Role.of(it).label },
                    {
                        role = it
                        cameras = if (it == Role.CAMERA.code) cameras.coerceIn(1, 4) else 0
                    },
                )
                if (role == Role.CAMERA.code) {
                    ChoiceRow("Cámaras conectadas", (1..4).toList(), cameras,
                        { "$it" }, { cameras = it })
                }
                Spacer(Modifier.height(Sp.xs))
                ActionButton(
                    text = "Aplicar tipo de nodo",
                    emphasis = ActionEmphasis.PRIMARY,
                    enabled = role != s.role || cameras != s.cameras,
                    confirm = ConfirmSpec(
                        title = "\u00bfCambiar el rol a ${Role.of(role).label}?",
                        body = "Cambiar el rol cambia lo que el nodo HACE en la malla, " +
                            "no solo como se llama.\n\n" +
                            when (role) {
                                1 -> "Como repetidor dejara de sacar trafico a Internet " +
                                    "y de vigilar cámaras. Si era el único router, la " +
                                    "plataforma deja de recibir alertas y nada lo avisa " +
                                    "desde el nodo."
                                2 -> "Como router sacara trafico a Internet: necesita " +
                                    "WiFi y el token de ingesta bien puestos, o las " +
                                    "alertas se quedaran en su cola."
                                else -> "Como cámara vigilara los relés del poste. " +
                                    "Comprueba cuantas cámaras tiene conectadas."
                            } +
                            "\n\nNo se aplica hasta reiniciar el nodo.",
                        confirmLabel = "Cambiar el rol",
                    ),
                ) {
                    val f = JSONObject().put("role", role)
                    f.put("cameras", if (role == Role.CAMERA.code) cameras else 0)
                    vm.saveSettings(f)
                }
            }
        }

        if (mesh != null) {
            item {
                SectionCard(
                    title = "Red de malla",
                    subtitle = "Cambiarla es la operación más delicada de esta app: el " +
                        "nodo deja de entenderse con los que sigan en la red anterior, y " +
                        "su código de emparejamiento cambia.",
                ) {
                    DataRow(
                        label = "Red actual",
                        value = mesh.netName.ifEmpty { "(la de compilacion)" },
                    )
                    DataRow(label = "Huella", value = mesh.netId.ifEmpty { "?" }, mono = true)
                    ThinDivider()
                    TextInput("Nombre de la red nueva", netName,
                        { netName = it.take(16) },
                        hint = "1 a 16 caracteres, solo ASCII imprimible")
                    TextInput("Frase de paso", netPass, { netPass = it.take(63) },
                        hint = "8 a 63 caracteres. NO se guarda en el móvil.")
                    TextInput("Repite el nombre de la red", netEcho,
                        { netEcho = it.take(16) },
                        hint = "Para que no se cambie de red por un desliz",
                        isError = netEcho.isNotEmpty() && netEcho != netName)
                    Text(
                        "Sin acentos ni enes: el teclado puede entregar la misma " +
                            "palabra con bytes distintos y la clave saldria diferente " +
                            "en cada nodo.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(Sp.xs))
                    DestructiveButton(
                        text = "Llevar este nodo a esa red",
                        icon = Icons.Filled.Hub,
                        enabled = netName.length in 1..16 &&
                            netPass.length in 8..63 &&
                            netEcho == netName &&
                            netName.all { it.code in 0x20..0x7E } &&
                            netPass.all { it.code in 0x20..0x7E },
                        confirm = ConfirmSpec(
                            title = "\u00bfLlevar el nodo a '$netName'?",
                            body = "Al reiniciar, este nodo dejara de entenderse con los " +
                                "que sigan en la red anterior. Si es el único que " +
                                "cambias, se queda solo en la malla.\n\n" +
                                "Su código de emparejamiento cambia. La app guardara el " +
                                "nuevo automáticamente en cuanto el nodo lo devuelva; si " +
                                "eso falla, te lo ensenara para que lo apuntes. Sin ese " +
                                "código, el nodo solo se recupera por el puerto " +
                                "serie.\n\nLa frase de paso no se guarda en el móvil.",
                            confirmLabel = "Cambiar de red",
                        ),
                    ) {
                        vm.changeMeshNetwork(netName, netPass)
                        // Fuera de memoria en cuanto se manda.
                        netPass = ""
                        netEcho = ""
                    }
                }
            }
        }

        item {
            SectionCard(
                title = "Radio",
                subtitle = "Solo se ofrecen los valores que el nodo admite: son los " +
                    "mismos que giran en su menú.",
            ) {
                ChoiceRow("Potencia de emisión", NodeSettings.POWER_OPTIONS, power,
                    { "$it dBm" }, { power = it })
                ChoiceRow("TTL de los mensajes propios", NodeSettings.TTL_OPTIONS, ttl,
                    { "$it saltos" }, { ttl = it })
                SwitchRow("Escuchar antes de transmitir (LBT)", lbt) { lbt = it }
            }
        }
        item {
            SectionCard(
                title = "Cadencias",
                subtitle = "Más rápido gasta más aire del presupuesto de duty cycle.",
            ) {
                ChoiceRow("Descubrimiento de vecinos", NodeSettings.HELLO_OPTIONS, hello,
                    { "${it / 1000} s" }, { hello = it })
                ChoiceRow("Latido de salud", NodeSettings.TELEM_OPTIONS, telem,
                    { "${it / 60000} min" }, { telem = it })
            }
        }
        item {
            SectionCard(title = "Pantalla y boton del nodo") {
                ChoiceRow("Rotacion automática", NodeSettings.ROTATE_OPTIONS, rotate,
                    { if (it == 0) "quieta" else "${it / 1000} s" }, { rotate = it })
                ChoiceRow("Contraste", listOf(0, 1, 2), contrast,
                    { listOf("bajo", "medio", "alto")[it] }, { contrast = it })
                ChoiceRow("Pulsacion corta hasta", NodeSettings.GESTURE_OPTIONS, gesture,
                    { "$it ms" }, { gesture = it })
                ChoiceRow(
                    "Pulsacion de emparejamiento",
                    NodeSettings.PAIR_GESTURE_OPTIONS, pairGesture,
                    { "$it ms" }, { pairGesture = it },
                )
            }
        }
        item {
            SectionCard(title = "Enlace móvil") {
                SwitchRow(
                    "Anunciarse por Bluetooth",
                    ble,
                    supporting = "Si se apaga, este móvil ya no encontrara el nodo: " +
                        "habrá que ir con un cable o levantar su AP desde el menú.",
                ) { ble = it }
                if (!ble && s.bleOn) {
                    Spacer(Modifier.height(Sp.xs))
                    NoticeCard(
                        title = "Vas a apagar el anuncio Bluetooth",
                        body = "En cuanto se guarde y el nodo reinicie, este móvil dejara " +
                            "de verlo en la busqueda. Asegurate de tener otra vía antes " +
                            "de bajarte del poste.",
                        severity = Severity.WARN,
                    )
                }
            }
        }
        item {
            ActionButton(
                text = "Guardar los ajustes cambiados",
                emphasis = ActionEmphasis.PRIMARY,
                enabled = hayCambios,
            ) {
                val changes = JSONObject()
                if (name != s.name) changes.put("name", name)
                if (power != s.txPowerDbm) changes.put("txPowerDbm", power)
                if (ttl != s.ttl) changes.put("ttl", ttl)
                if (lbt != s.lbt) changes.put("lbt", lbt)
                if (hello != s.helloMs) changes.put("helloMs", hello)
                if (telem != s.telemMs) changes.put("telemMs", telem)
                if (rotate != s.rotateMs) changes.put("rotateMs", rotate)
                if (contrast != s.contrast) changes.put("contrast", contrast)
                if (gesture != s.gestShortMs) changes.put("gestShortMs", gesture)
                if (pairGesture != s.gestPairMs) changes.put("gestPairMs", pairGesture)
                if (ble != s.bleOn) changes.put("bleOn", ble)
                vm.saveSettings(changes)
            }
        }
        item {
            Text(
                "Solo se manda lo que has tocado. Lo que no viaja, no se toca en el nodo.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}
