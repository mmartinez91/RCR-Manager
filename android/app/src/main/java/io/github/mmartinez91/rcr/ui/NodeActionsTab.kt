package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.RestartAlt
import androidx.compose.material.icons.filled.SettingsBackupRestore
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.core.NodeSettings
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ConfirmSpec
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.DestructiveButton
import io.github.mmartinez91.rcr.ui.components.NodeListItem
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState
import org.json.JSONObject

/**
 * Las acciones del nodo, en dos sitios distintos de la ficha.
 *
 * PRUEBAS es lo que se repite una docena de veces al poner en marcha un poste
 * (te oyen, vecinos, alarma de prueba) y tiene pestana propia. MANTENIMIENTO
 * (acceso remoto, guardar, fabrica, reiniciar) se toca una vez y vive dentro
 * de Ajustes: antes compartian pestana y "Reiniciar el nodo" quedaba a un
 * desplazamiento de "Ver quien me oye".
 */
internal enum class ActionsPart { PRUEBAS, MANTENIMIENTO }

@Composable
internal fun ActionsTab(state: UiState, vm: AppViewModel, part: ActionsPart) {
    val connected = state.connected ?: return
    val net = connected.snapshot.net

    ScreenList(hasFab = false) {
        if (part == ActionsPart.PRUEBAS) {
            item {
                SectionCard(
                    title = "Puesta en marcha",
                    subtitle = "El orden importa: primero comprobar que alguien te oye, " +
                        "y solo después disparar la alarma de prueba.",
                ) {
                    ActionButton("Presentarse y pedir respuesta") {
                        vm.runAction("hello", "Presentandose\u2026")
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton("Ver quien me oye") {
                        vm.runAction("neighbors", "Preguntando por los vecinos\u2026")
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton("Enviar un ping") { vm.runAction("ping", "Enviando ping\u2026") }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton("Baliza de 2 minutos") {
                        vm.runAction("beacon", "Arrancando la baliza\u2026")
                    }
                }
            }

            if (connected.snapshot.neighbors.isNotEmpty()) {
                item {
                    SectionCard(
                        title = "Vecinos",
                        subtitle = "'Te oye' es lo que de verdad dice si el poste está bien " +
                            "puesto: oirle a el no basta.",
                    ) {
                        connected.snapshot.neighbors.forEach { n ->
                            // NodeListItem y no una fila de dato: esto es una LISTA
                            // de nodos, y el "te oye / NO te oye" es una etiqueta de
                            // estado, no un valor. El chip lleva icono ademas de
                            // color, que es lo que queda cuando pega el sol.
                            NodeListItem(
                                title = "Nodo ${n.id}",
                                subtitle = "${n.rssiDbm} dBm \u00b7 hace ${n.ageS} s",
                                // `alive` dice si el firmware aun considera vigente
                                // esa entrada de su tabla. Sin mirarlo, un enlace ya
                                // caducado salia en verde con "te oye" mientras el
                                // mapa, en la misma app, ya no dibujaba ese enlace:
                                // dos verdades distintas de la misma tabla. Y la
                                // caminata de cobertura se hace con esta lista.
                                badge = when {
                                    !n.alive -> "caducado"
                                    n.hearsMe -> "te oye"
                                    else -> "NO te oye"
                                },
                                badgeSeverity = when {
                                    !n.alive -> Severity.WARN
                                    n.hearsMe -> Severity.OK
                                    else -> Severity.DANGER
                                },
                                // El sentido de vuelta y la dispersion del enlace: un
                                // enlace que va y viene con 30 dB de diferencia entre
                                // el mejor y el peor no es un enlace, es suerte.
                                mono = buildString {
                                    if (n.reverseDbm != 0) {
                                        append("vuelta ${n.reverseDbm} dBm")
                                    }
                                    if (n.bestDbm != 0 || n.worstDbm != 0) {
                                        if (isNotEmpty()) append("  \u00b7  ")
                                        append("historico ${n.bestDbm}\u2026${n.worstDbm} dBm")
                                    }
                                    if (n.heard > 0) {
                                        if (isNotEmpty()) append("  \u00b7  ")
                                        append("el oye a ${n.heard}")
                                    }
                                }.ifEmpty { null },
                            )
                        }
                    }
                }
            }

            item {
                SectionCard(
                    title = "Prueba de extremo a extremo",
                    subtitle = "La alarma simulada viaja marcada: la plataforma la registra " +
                        "pero NO avisa a emergencias. Es lo que cierra el circulo \u2014 radio, " +
                        "ruta hasta un router, subida a la nube y las coordenadas nuevas.",
                ) {
                    ActionButton("Emitir alarma SIMULADA") {
                        vm.runAction("testAlarm", "Emitiendo alarma de prueba\u2026")
                    }
                    if (connected.hello.role.code == 0) {
                        Spacer(Modifier.height(Sp.xs))
                        ActionButton("Consultar la cámara 1 por ISAPI") {
                            vm.runAction(
                                "probeCamera", "Consultando la cámara\u2026",
                                JSONObject().put("cam", 1)
                            )
                        }
                        Spacer(Modifier.height(Sp.xs))
                        ActionButton("Rearmar la cámara 1") {
                            vm.runAction("rearm", "Rearmando\u2026", JSONObject().put("cam", 1))
                        }
                    }
                }
            }
        }

        if (part == ActionsPart.MANTENIMIENTO) {
            item {
                SectionCard(
                    title = "Acceso remoto del nodo",
                    subtitle = net?.let {
                        if (it.hasTemporaryAccess) {
                            "Permiso temporal sobre '${it.accessIface}', quedan " +
                                "${it.accessLeftS} s"
                        } else if (it.apActive) {
                            "AP activo: ${it.apSsid}, se apaga en ${it.apOffInS} s"
                        } else {
                            "Sin permiso temporal. IP en la LAN: " +
                                it.ip.ifEmpty { "sin IP" }
                        }
                    },
                ) {
                    if (net != null && net.wifiModeNow != net.wifiMode) {
                        // El modo efectivo puede no ser el guardado: un permiso
                        // temporal levanta el AP sin cambiar el ajuste. Decirlo,
                        // porque al caducar el nodo vuelve al modo de la izquierda.
                        DataRow(
                            label = "Modo WiFi",
                            value = "ahora ${NodeSettings.WIFI_LABELS.getOrElse(net.wifiModeNow) { "?" }}",
                            supporting = "guardado " +
                                NodeSettings.WIFI_LABELS.getOrElse(net.wifiMode) { "?" } +
                                ": al caducar el permiso, el nodo vuelve a ese",
                            severity = Severity.WARN,
                        )
                    }
                    // 'access' es la via generica del firmware: concede una
                    // interfaz durante unos minutos y la retira sola. apOn/apOff
                    // son el atajo para el caso del AP.
                    ActionButton("Permitir WiFi cliente 10 min") {
                        vm.runAction(
                            "access", "Concediendo acceso\u2026",
                            JSONObject().put("iface", "sta").put("minutes", 10)
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton("Permitir Bluetooth 10 min") {
                        vm.runAction(
                            "access", "Concediendo acceso\u2026",
                            JSONObject().put("iface", "ble").put("minutes", 10)
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton("Levantar el AP 10 minutos") {
                        vm.runAction(
                            "apOn", "Levantando el AP\u2026", JSONObject().put("minutes", 10)
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton("Bajar el AP") { vm.runAction("apOff", "Bajando el AP\u2026") }
                    Spacer(Modifier.height(Sp.xs))
                    // Con confirmacion: si la sesion actual va POR esa interfaz,
                    // retirarla corta la conversacion en marcha. Recuperarla exige
                    // el gesto del iman en el poste.
                    ActionButton(
                        text = "Retirar el permiso ya",
                        confirm = ConfirmSpec(
                            title = "\u00bfRetirar el permiso?",
                            body = "Si estás hablando con el nodo por esa misma interfaz, la " +
                                "sesión se corta aquí mismo y hay que volver a abrirla con el " +
                                "iman en el poste.",
                            confirmLabel = "Retirar",
                        ),
                    ) {
                        vm.runAction(
                            "access", "Retirando acceso\u2026", JSONObject().put("iface", "off")
                        )
                    }
                    if (net?.mdns?.isNotEmpty() == true) {
                        DataRow(label = "Nombre mDNS", value = net.mdns, mono = true)
                    }
                }
            }

            // NO HAY OTA. La tarjeta que habia aqui subia a POST /ota, y esa ruta
            // no existe: src/config_http.cpp solo registra "/rpc" y "/". El
            // servidor contestaba 404 y la app lo ensenaba como un fallo de red,
            // asi que el sintoma era "reintentalo" en lugar de "esto no existe".
            //
            // Consecuencia practica que conviene tener escrita: actualizar el
            // firmware exige cable y subir al poste. Es lo que hace que cada
            // discrepancia entre esta app y el firmware se pague con un
            // desplazamiento, y la razon por la que manda siempre el firmware.

            item {
                SectionCard(
                    title = "Mantenimiento",
                    subtitle = "'Valores de fabrica' repone los ajustes de radio y pantalla, " +
                        "y NO borra la posición ni la calibración: recuperarlas exigiria " +
                        "volver al monte.",
                ) {
                    ActionButton("Guardar todo en la flash del nodo") {
                        vm.runAction("save", "Guardando\u2026")
                    }
                    Spacer(Modifier.height(Sp.xs))
                    // DestructiveButton y no ActionButton: estas dos se pagan con
                    // un desplazamiento si salen mal, y hasta ahora se disparaban
                    // con un solo toque, con guantes, al lado de "Guardar".
                    DestructiveButton(
                        text = "Valores de fabrica de los ajustes",
                        icon = Icons.Filled.SettingsBackupRestore,
                        confirm = ConfirmSpec(
                            title = "\u00bfReponer los valores de fabrica?",
                            body = "Se pierden potencia, TTL, cadencias y contraste tal como " +
                                "están ahora. La posición y la calibración de cámaras NO se " +
                                "tocan. Habra que volver a ajustar la radio de este poste.",
                            confirmLabel = "Reponer",
                        ),
                    ) { vm.runAction("defaults", "Reponiendo valores\u2026") }
                    Spacer(Modifier.height(Sp.xs))
                    DestructiveButton(
                        text = "Reiniciar el nodo",
                        icon = Icons.Filled.RestartAlt,
                        confirm = ConfirmSpec(
                            title = "\u00bfReiniciar el nodo?",
                            body = "El nodo deja de dar servicio mientras arranca y la sesión " +
                                "de configuración se cierra. Lo que no se haya guardado en la " +
                                "flash se pierde.",
                            confirmLabel = "Reiniciar",
                        ),
                    ) { vm.runAction("reboot", "Reiniciando\u2026") }
                }
            }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}
