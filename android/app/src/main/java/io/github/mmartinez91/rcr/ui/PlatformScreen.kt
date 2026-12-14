package io.github.mmartinez91.rcr.ui

import io.github.mmartinez91.rcr.ui.theme.NodeHealth
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.CollapsibleCard
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.HeroCard
import io.github.mmartinez91.rcr.ui.components.MetricSize
import io.github.mmartinez91.rcr.ui.components.MetricTile
import io.github.mmartinez91.rcr.ui.components.NodeListItem
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

/**
 * Plataforma web: donde va lo que se escribe en el nodo.
 *
 * La pantalla existe sobre todo por la cola de pendientes. El caso real es:
 * el tecnico configura seis postes sin cobertura, baja al coche, y aqui es
 * donde se acuerda de que la plataforma todavia no sabe nada.
 *
 * El contenido vive en [platformItems] para que [SettingsScreen] monte un
 * unico ScreenList por pantalla; este composable queda como envoltorio fino
 * por si alguien pinta la plataforma suelta.
 */
@Composable
fun PlatformScreen(state: UiState, vm: AppViewModel) {
    ScreenList(hasFab = true) {
        platformItems(state = state, vm = vm)
    }
}

/**
 * Los bloques de la plataforma como items de un [ScreenList]. Las claves de
 * item son fijas a proposito: el aviso de "Atencion" de [SettingsScreen]
 * aparece y desaparece delante de estos items, y sin clave el estado guardado
 * de cada tarjeta (la URL a medio teclear) se remaparia por posicion.
 */
enum class PlatformSection { SUMMARY, ACCOUNT, SYNC, INVENTORY }

fun LazyListScope.platformItems(
    state: UiState,
    vm: AppViewModel,
    section: PlatformSection = PlatformSection.SUMMARY,
) {
    val summary = section == PlatformSection.SUMMARY
    // La cola manda: es el dato por el que se abre esta pantalla.
    if (summary || section == PlatformSection.SYNC) {
        item(key = "pendiente") {
            val pending = remember(state.pendingCount) { vm.pendingChanges() }
            HeroCard(
                title = "Pendiente de subir",
                subtitle = if (pending.isEmpty()) {
                    "Nada en cola: el nodo y la plataforma dicen lo mismo."
                } else {
                    "Ya escrito en los nodos. La plataforma calcula la posición del " +
                        "fuego con SU copia, así que hasta que esto se suba sigue " +
                        "usando los datos viejos."
                },
            ) {
                MetricTile(
                    value = state.pendingCount.toString(),
                    label = "Cambios en cola",
                    severity = if (state.pendingCount > 0) Severity.WARN else Severity.NEUTRAL,
                    size = MetricSize.LARGE,
                    modifier = Modifier.fillMaxWidth(),
                )
                pending.forEach { change ->
                    DataRow(
                        label = change.describe,
                        value = if (change.lastError.isEmpty()) "en cola" else change.lastError,
                        severity = if (change.lastError.isEmpty()) Severity.NEUTRAL else Severity.DANGER,
                    )
                }
                if (pending.isNotEmpty()) {
                    Spacer(Modifier.height(Sp.s))
                    ActionButton(
                        "Subir ahora",
                        emphasis = ActionEmphasis.PRIMARY,
                        enabled = state.platformLoggedIn,
                    ) { vm.syncPlatform() }
                    if (!state.platformLoggedIn) {
                        Text(
                            "Entra primero en la plataforma.",
                            style = MaterialTheme.typography.bodyLarge,
                            color = StatusBad,
                            modifier = Modifier.padding(top = Sp.xs),
                        )
                    }
                }
            }
        }
    }

    if (summary || section == PlatformSection.ACCOUNT) {
        item(key = "sesion") {
            SectionCard(
                title = "Cuenta",
                subtitle = "Para escribir la ficha de un nodo hace falta técnico o " +
                    "más. Para las frases de paso de las redes, administrador.",
            ) {
                if (state.platformLoggedIn) {
                    DataRow(label = "Entrado como", value = state.platformUser, severity = Severity.OK)
                    state.platformSession?.let { ses ->
                        // El cliente NO es un adorno: el token va atado a el, y
                        // subir la posicion de un poste con la sesion en el
                        // cliente equivocado la escribe en su inventario.
                        DataRow(
                            label = "Cliente",
                            value = ses.tenantName.ifEmpty { ses.tenantSlug }.ifEmpty { "—" },
                        )
                        DataRow(
                            label = "Rol",
                            value = if (ses.staff) "RCR · super-admin" else ses.role.label,
                        )
                        if (ses.staff) {
                            Text(
                                "Tu cuenta es de RCR: ves y escribes en el " +
                                    "cliente en el que has entrado, no en todos a " +
                                    "la vez. Cambia de cliente para trabajar en otro.",
                                style = MaterialTheme.typography.bodyLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    Text(
                        "La contraseña queda guardada cifrada en el llavero del móvil " +
                            "para poder renovar la sesión sin volver a pedirla: el token " +
                            "dura 12 h y una jornada de campo es más larga. Con 'Salir' " +
                            "se borra.",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = Sp.xs),
                    )
                    Spacer(Modifier.height(Sp.xs))
                    Row(horizontalArrangement = Arrangement.spacedBy(Sp.xs)) {
                        ActionButton(
                            "Cambiar de cliente",
                            modifier = Modifier.weight(1f),
                        ) { vm.platformChangeTenant() }
                        ActionButton(
                            "Salir",
                            modifier = Modifier.weight(1f),
                        ) { vm.platformLogout() }
                    }
                } else {
                    DataRow(label = "Acceso", value = "Invitado")
                    Text(
                        "Puedes configurar nodos localmente por Bluetooth y Wi‑Fi. " +
                            "Inicia sesión para consultar redes y nodos de tu cuenta.",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(
                        "Iniciar sesión en RCR",
                        emphasis = ActionEmphasis.PRIMARY,
                    ) { vm.returnToLogin() }
                }
            }
        }

        if (state.choosingTenant) {
            item(key = "tenants") {
                // Slug escrito a mano: es el camino del personal de RCR, que
                // puede entrar en clientes de los que no es miembro y por tanto no
                // salen en ninguna lista.
                var tenantSlug by rememberSaveable { mutableStateOf("") }
                SectionCard(
                    title = "Elige cliente",
                    subtitle = "El token de sesión va atado a UNO. Cambiarlo " +
                        "emite otro: el anterior seguia apuntando al cliente " +
                        "anterior.",
                ) {
                    state.tenantChoices.forEach { t ->
                        NodeListItem(
                            title = t.name.ifEmpty { t.slug },
                            subtitle = t.role.label,
                            onClick = { vm.platformPickTenant(t.slug) },
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    // El personal de RCR puede entrar en clientes de
                    // los que no es miembro, y esos no salen en la lista.
                    TextInput(
                        label = "…o escribe el identificador del cliente",
                        value = tenantSlug,
                        onChange = {
                            tenantSlug = it.lowercase()
                                .filter { c -> c.isLetterOrDigit() || c == '-' }
                        },
                        mono = true,
                    )
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(
                        "Entrar en $tenantSlug",
                        emphasis = ActionEmphasis.PRIMARY,
                        enabled = tenantSlug.isNotEmpty(),
                    ) { vm.platformPickTenant(tenantSlug) }
                }
            }
        }

    }

    if ((summary || section == PlatformSection.INVENTORY) && state.platformLoggedIn) {
        item(key = "inventario") {
            SectionCard(
                title = "Inventario del cliente",
                subtitle = "Redes y nodos disponibles en la plataforma LoRa.",
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(Sp.xs)) {
                    MetricTile(
                        value = state.remoteNetworks.size.toString(),
                        label = "Redes",
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        value = state.remoteNodes.size.toString(),
                        label = "Nodos",
                        size = MetricSize.MEDIUM,
                        modifier = Modifier.weight(1f),
                    )
                }
                Spacer(Modifier.height(Sp.xs))
                ActionButton("Actualizar inventario") { vm.refreshPlatformInventory() }
                state.remoteNetworks.forEach { network ->
                    Spacer(Modifier.height(Sp.xs))
                    NodeListItem(
                        title = network.name.ifEmpty { network.slug },
                        subtitle = "${network.nodeCount} nodos · ${network.slug}",
                        badge = network.slug,
                    )
                }
                state.remoteNodes.take(12).forEach { node ->
                    NodeListItem(
                        title = node.name,
                        subtitle = buildString {
                            append(node.network.ifEmpty { "Red sin nombre" })
                            if (node.site.isNotEmpty()) append(" · ${node.site}")
                        },
                        badge = NodeHealth.of(node.level).label,
                        badgeSeverity = NodeHealth.of(node.level).severity,
                    )
                }
                if (state.remoteNodes.size > 12) {
                    Text(
                        "Mostrando 12 de ${state.remoteNodes.size} nodos.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }

    if (summary || section == PlatformSection.SYNC) {
        item(key = "doscopias") {
            CollapsibleCard(title = "Por que dos copias") {
                Text(
                    "La posición vive en el nodo porque es el dato del hierro: si el " +
                        "poste se mueve, viaja con el, y la plataforma puede resembrarse " +
                        "leyendo los nodos.\n\n" +
                        "Pero es la plataforma la que proyecta el pixel de la cámara " +
                        "sobre el terreno para decir dónde está el fuego, y para eso usa " +
                        "su propia copia. Las dos tienen que decir lo mismo, y esta cola " +
                        "es lo que lo hace visible cuando no lo dicen.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
