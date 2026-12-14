package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Sensors
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.core.PairingCode
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.core.TransportKind
import io.github.mmartinez91.rcr.data.SavedNode
import io.github.mmartinez91.rcr.transport.DiscoveredNode
import io.github.mmartinez91.rcr.transport.HttpTransport
import io.github.mmartinez91.rcr.ui.components.NodeListItem
import io.github.mmartinez91.rcr.ui.components.mark
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

private enum class NodeFilter(val label: String) {
    ALL("Todos"),
    BLE("Bluetooth"),
    WIFI("Wi-Fi"),
}

internal data class NodesScreenActions(
    val isPaired: (Int) -> Boolean,
    val connectBle: (Int, String, String) -> Unit,
    val connectHttp: (Int, String) -> Unit,
    val connectVirginBle: (String, String) -> Unit,
    val connectVirginHttp: (String) -> Unit,
    val pair: (Int, String, String, Int) -> String?,
    val forget: (Int) -> Unit,
)

/**
 * Catálogo compacto de nodos. La pantalla contiene únicamente filtros,
 * búsqueda y dispositivos; red, cuenta y sincronización viven en sus propias
 * secciones para no desplazar la lista principal.
 */
@Composable
fun NodesScreen(
    state: UiState,
    vm: AppViewModel,
    onOpenNode: () -> Unit,
    onRequestPermissions: () -> Unit,
    hasPermissions: Boolean,
) = NodesScreenContent(
    state = state,
    actions = NodesScreenActions(
        isPaired = vm::isPaired,
        connectBle = vm::connectBle,
        connectHttp = vm::connectHttp,
        connectVirginBle = vm::connectVirginBle,
        connectVirginHttp = vm::connectVirginHttp,
        pair = vm::pair,
        forget = vm::forget,
    ),
    onOpenNode = onOpenNode,
    onRequestPermissions = onRequestPermissions,
    hasPermissions = hasPermissions,
    bleAvailable = vm.bleScanner.available,
    bleEnabled = vm.bleScanner.enabled,
)

@Composable
internal fun NodesScreenContent(
    state: UiState,
    actions: NodesScreenActions,
    onOpenNode: () -> Unit,
    onRequestPermissions: () -> Unit,
    hasPermissions: Boolean,
    bleAvailable: Boolean,
    bleEnabled: Boolean,
) {
    var filter by rememberSaveable { mutableStateOf(NodeFilter.ALL) }
    var pairing by remember { mutableStateOf<PairTarget?>(null) }
    var manualHost by remember { mutableStateOf<SavedNode?>(null) }
    var forgetting by remember { mutableStateOf<SavedNode?>(null) }

    val unpairedDiscovered = state.discovered.filter { found ->
        found.nodeId <= 0 || !actions.isPaired(found.nodeId)
    }
    val visibleSaved = state.saved.filter { node ->
        when (filter) {
            NodeFilter.ALL -> true
            NodeFilter.BLE -> node.bleAddress != null || state.discovered.any {
                it.nodeId == node.nodeId && it.kind == TransportKind.BLE
            }
            NodeFilter.WIFI -> node.host != null || state.discovered.any {
                it.nodeId == node.nodeId && it.kind == TransportKind.WIFI
            }
        }
    }
    // El mismo nodo visto por Bluetooth Y por WiFi salia como dos placas
    // ("RTR-2" y "Nodo 2"). En "Todos" va una sola fila, la de Bluetooth, que
    // trae rol y bateria; al emparejar se guardan las dos vias. Los filtros
    // Bluetooth y Wi-Fi siguen ensenando cada via por separado.
    val gemelos = unpairedDiscovered.filter { it.nodeId > 0 }.groupBy { it.nodeId }
    fun representante(found: DiscoveredNode): Boolean {
        val grupo = gemelos[found.nodeId] ?: return true
        val elegido = grupo.firstOrNull { it.kind == TransportKind.BLE } ?: grupo.first()
        return found === elegido
    }
    val visibleDiscovered = unpairedDiscovered.filter { found ->
        when (filter) {
            NodeFilter.ALL -> found.nodeId <= 0 || representante(found)
            NodeFilter.BLE -> found.kind == TransportKind.BLE
            NodeFilter.WIFI -> found.kind == TransportKind.WIFI
        }
    }
    val visibleCount = visibleSaved.size + visibleDiscovered.size

    ScreenList(hasFab = false) {
        item(key = "node-filters") {
            NodeFilterBar(
                selected = filter,
                counts = NodeFilter.entries.associateWith { candidate ->
                    val saved = state.saved.count { node ->
                        when (candidate) {
                            NodeFilter.ALL -> true
                            NodeFilter.BLE -> node.bleAddress != null || state.discovered.any {
                                it.nodeId == node.nodeId && it.kind == TransportKind.BLE
                            }
                            NodeFilter.WIFI -> node.host != null || state.discovered.any {
                                it.nodeId == node.nodeId && it.kind == TransportKind.WIFI
                            }
                        }
                    }
                    val found = unpairedDiscovered.count {
                        candidate == NodeFilter.ALL && (it.nodeId <= 0 || representante(it)) ||
                            candidate == NodeFilter.BLE && it.kind == TransportKind.BLE ||
                            candidate == NodeFilter.WIFI && it.kind == TransportKind.WIFI
                    }
                    saved + found
                },
                onSelect = { filter = it },
            )
        }

        // El hueco de la barra existe SIEMPRE: aparecer y desaparecer al
        // buscar empujaba la lista entera hacia abajo, y el toque que iba a
        // un nodo caia en la fila de encima.
        item(key = "node-scanning") {
            Box(Modifier.fillMaxWidth().height(4.dp)) {
                if (state.scanning) {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth(),
                        color = MaterialTheme.colorScheme.primary,
                        trackColor = MaterialTheme.colorScheme.surfaceContainerLow,
                    )
                }
            }
        }

        item(key = "node-count") {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    shape = MaterialTheme.shapes.small,
                    color = MaterialTheme.colorScheme.secondaryContainer,
                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                    modifier = Modifier.size(36.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            Icons.Outlined.Sensors,
                            contentDescription = null,
                            modifier = Modifier.size(21.dp),
                        )
                    }
                }
                Spacer(Modifier.width(10.dp))
                Text(
                    "$visibleCount " + if (visibleCount == 1) "nodo" else "nodos",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { pairing = PairTarget() }) {
                    Text("Emparejar")
                }
            }
        }

        if (!hasPermissions) {
            item(key = "node-permissions") {
                CompactNodeNotice(
                    text = "Concede acceso a dispositivos cercanos para buscar nodos por Bluetooth.",
                    action = "Conceder permisos",
                    onAction = onRequestPermissions,
                )
            }
        } else if (!bleAvailable && filter == NodeFilter.BLE) {
            item(key = "node-no-ble") {
                CompactNodeNotice(
                    text = "Este dispositivo no dispone de Bluetooth LE.",
                )
            }
        } else if (!bleEnabled && filter == NodeFilter.BLE) {
            item(key = "node-ble-off") {
                CompactNodeNotice(
                    text = "Bluetooth está desactivado. Actívalo para buscar nodos cercanos.",
                )
            }
        }

        item(key = "node-list") {
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = MaterialTheme.shapes.medium,
                color = MaterialTheme.colorScheme.surfaceContainerLow,
                tonalElevation = 0.dp,
            ) {
                if (visibleCount == 0) {
                    Column(
                        modifier = Modifier.padding(horizontal = 24.dp, vertical = 32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            "No hay nodos en este filtro",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            "Usa la búsqueda de la cabecera o empareja uno manualmente.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(top = 6.dp),
                        )
                        OutlinedButton(
                            onClick = { pairing = PairTarget() },
                            modifier = Modifier.padding(top = 16.dp),
                        ) {
                            Text("Emparejar nodo")
                        }
                    }
                } else {
                    Column {
                        var rowIndex = 0
                        visibleSaved.forEach { node ->
                            val seen = state.discovered.filter { it.nodeId == node.nodeId }
                            val seenBle = seen.firstOrNull { it.kind == TransportKind.BLE }
                            val seenWifi = seen.firstOrNull { it.kind == TransportKind.WIFI }
                            val connected = state.connected?.hello?.id == node.nodeId
                            val occupied = seen.any { it.sessionOpen }
                            val statusText = when {
                                connected -> "Conectado"
                                occupied -> "Ocupado"
                                seenBle != null && seenWifi != null -> "BLE · Wi-Fi"
                                seenBle != null -> "Bluetooth"
                                seenWifi != null -> "Wi-Fi"
                                else -> "Guardado"
                            }
                            val statusSeverity = when {
                                occupied -> Severity.WARN
                                connected || seen.isNotEmpty() -> Severity.OK
                                else -> Severity.NEUTRAL
                            }
                            val open: () -> Unit = {
                                when (filter) {
                                    NodeFilter.WIFI -> if (seenWifi != null) {
                                        actions.connectHttp(node.nodeId, seenWifi.address)
                                    } else {
                                        manualHost = node
                                    }
                                    NodeFilter.BLE -> {
                                        val address = seenBle?.address ?: node.bleAddress
                                        if (address != null) {
                                            actions.connectBle(node.nodeId, address, node.title)
                                        }
                                    }
                                    NodeFilter.ALL -> when {
                                        seenBle != null -> actions.connectBle(
                                            node.nodeId,
                                            seenBle.address,
                                            node.title,
                                        )
                                        seenWifi != null -> actions.connectHttp(
                                            node.nodeId,
                                            seenWifi.address,
                                        )
                                        node.bleAddress != null -> actions.connectBle(
                                            node.nodeId,
                                            node.bleAddress,
                                            node.title,
                                        )
                                        else -> manualHost = node
                                    }
                                }
                            }
                            SavedNodeRow(
                                node = node,
                                status = statusText,
                                statusSeverity = statusSeverity,
                                onOpen = if (connected) onOpenNode else open,
                                onBle = (seenBle?.address ?: node.bleAddress)?.let { address ->
                                    { actions.connectBle(node.nodeId, address, node.title) }
                                },
                                onWifi = { manualHost = node },
                                onForget = { forgetting = node },
                            )
                            rowIndex++
                            if (rowIndex < visibleCount) NodeRowDivider()
                        }
                        visibleDiscovered.forEach { found ->
                            DiscoveredRow(
                                found = found,
                                paired = found.nodeId > 0 && actions.isPaired(found.nodeId),
                                virgin = found.looksVirgin,
                                onEnroll = {
                                    if (found.kind == TransportKind.BLE) {
                                        actions.connectVirginBle(found.address, found.title)
                                    } else {
                                        actions.connectVirginHttp(found.address)
                                    }
                                },
                                onConnect = {
                                    if (found.kind == TransportKind.BLE) {
                                        actions.connectBle(found.nodeId, found.address, found.title)
                                    } else {
                                        actions.connectHttp(found.nodeId, found.address)
                                    }
                                },
                                onPair = {
                                    pairing = PairTarget(
                                        nodeId = found.nodeId,
                                        role = found.role ?: Role.CAMERA,
                                        suggestedLabel = found.advertisedName,
                                        bleAddress = if (found.kind == TransportKind.BLE) {
                                            found.address
                                        } else {
                                            gemelos[found.nodeId]
                                                ?.firstOrNull { it.kind == TransportKind.BLE }?.address
                                        },
                                        host = if (found.kind == TransportKind.WIFI) {
                                            found.address
                                        } else {
                                            gemelos[found.nodeId]
                                                ?.firstOrNull { it.kind == TransportKind.WIFI }?.address
                                        },
                                    )
                                },
                            )
                            rowIndex++
                            if (rowIndex < visibleCount) NodeRowDivider()
                        }
                    }
                }
            }
        }
    }

    pairing?.let { target ->
        PairDialog(
            target = target,
            onDismiss = { pairing = null },
            onConfirm = { nodeId, code, label, role ->
                val problem = actions.pair(nodeId, code, label, role.code)
                if (problem == null) pairing = null
                problem
            },
        )
    }

    manualHost?.let { node ->
        HostDialog(
            node = node,
            initial = node.host ?: HttpTransport.SOFTAP_IP,
            onDismiss = { manualHost = null },
            onConfirm = { host ->
                manualHost = null
                actions.connectHttp(node.nodeId, host)
            },
        )
    }

    forgetting?.let { node ->
        AlertDialog(
            onDismissRequest = { forgetting = null },
            title = { Text("Olvidar ${node.title}?") },
            text = {
                Text(
                    "Se borrará su código de emparejamiento del móvil. " +
                        "El nodo seguirá funcionando sin cambios.",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    actions.forget(node.nodeId)
                    forgetting = null
                }) { Text("Olvidar") }
            },
            dismissButton = {
                TextButton(onClick = { forgetting = null }) { Text("Cancelar") }
            },
        )
    }
}

@Composable
private fun NodeFilterBar(
    selected: NodeFilter,
    counts: Map<NodeFilter, Int>,
    onSelect: (NodeFilter) -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Row(Modifier.padding(4.dp)) {
            NodeFilter.entries.forEach { filter ->
                val active = filter == selected
                Surface(
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 52.dp)
                        .clickable { onSelect(filter) },
                    shape = MaterialTheme.shapes.small,
                    color = if (active) {
                        MaterialTheme.colorScheme.surface
                    } else {
                        Color.Transparent
                    },
                    contentColor = if (active) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Text(
                            "${filter.label} (${counts[filter] ?: 0})",
                            style = MaterialTheme.typography.bodyLarge,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CompactNodeNotice(
    text: String,
    action: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        Column(Modifier.padding(18.dp)) {
            Text(
                text,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (action != null && onAction != null) {
                TextButton(
                    onClick = onAction,
                    modifier = Modifier.align(Alignment.End),
                ) { Text(action) }
            }
        }
    }
}

@Composable
private fun SavedNodeRow(
    node: SavedNode,
    status: String,
    statusSeverity: Severity,
    onOpen: () -> Unit,
    onBle: (() -> Unit)?,
    onWifi: () -> Unit,
    onForget: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }
    NodeListItem(
        title = node.title,
        subtitle = "${node.roleEnum.label} · nodo ${node.nodeId}",
        mark = node.roleEnum.mark(),
        onClick = onOpen,
        trailing = {
            Box {
                Row(
                    modifier = Modifier.clickable { menuOpen = true },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    NodeStateTrailing(status, statusSeverity)
                }
                DropdownMenu(
                    expanded = menuOpen,
                    onDismissRequest = { menuOpen = false },
                ) {
                    if (onBle != null) {
                        DropdownMenuItem(
                            text = { Text("Conectar por Bluetooth") },
                            onClick = {
                                menuOpen = false
                                onBle()
                            },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text("Conectar por Wi-Fi") },
                        onClick = {
                            menuOpen = false
                            onWifi()
                        },
                    )
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = { Text("Olvidar", color = MaterialTheme.colorScheme.error) },
                        onClick = {
                            menuOpen = false
                            onForget()
                        },
                    )
                }
            }
        },
    )
}

@Composable
private fun DiscoveredRow(
    found: DiscoveredNode,
    paired: Boolean,
    virgin: Boolean,
    onEnroll: () -> Unit,
    onConnect: () -> Unit,
    onPair: () -> Unit,
) {
    val action = when {
        virgin -> "Dar de alta"
        paired -> "Conectar"
        else -> "Emparejar"
    }
    val click = when {
        virgin -> onEnroll
        paired -> onConnect
        else -> onPair
    }
    // El punto dice el ESTADO y el texto es la ACCION. Antes los dos iban en
    // el verde de "todo bien", y un nodo sin emparejar parecia listo cuando
    // le falta justo un paso. Como los dispositivos por adoptar de UniFi:
    // accion en el azul de marca, estado neutro hasta que este emparejado.
    val severity = when {
        found.sessionOpen -> Severity.WARN
        virgin -> Severity.WARN
        paired -> Severity.OK
        else -> Severity.NEUTRAL
    }
    NodeListItem(
        title = found.title,
        subtitle = found.subtitle,
        mono = found.address,
        mark = found.role?.mark(),
        severity = if (virgin) Severity.WARN else Severity.NEUTRAL,
        trailing = {
            NodeStateTrailing(action, severity, textColor = MaterialTheme.colorScheme.primary)
        },
        onClick = click,
    )
}

@Composable
private fun NodeStateTrailing(
    text: String,
    severity: Severity,
    // Por defecto el texto lleva el color del estado (filas de nodos ya
    // emparejados: "Bluetooth", "Guardado"). Cuando el texto es una accion,
    // se pinta como accion y el estado queda solo en el punto.
    textColor: androidx.compose.ui.graphics.Color? = null,
) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            text,
            style = MaterialTheme.typography.bodySmall,
            color = textColor ?: MaterialTheme.status.content(severity),
            maxLines = 1,
        )
        Spacer(Modifier.width(8.dp))
        Surface(
            shape = CircleShape,
            color = MaterialTheme.status.content(severity),
            modifier = Modifier.size(10.dp),
            content = {},
        )
        Spacer(Modifier.width(4.dp))
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(26.dp),
        )
    }
}

@Composable
private fun NodeRowDivider() {
    HorizontalDivider(
        modifier = Modifier.padding(horizontal = 18.dp),
        color = MaterialTheme.colorScheme.outlineVariant,
    )
}

/** Lo que se sabe del nodo antes de teclear el código. */
data class PairTarget(
    val nodeId: Int = 0,
    val role: Role = Role.CAMERA,
    val suggestedLabel: String = "",
    val bleAddress: String? = null,
    val host: String? = null,
)

@Composable
private fun PairDialog(
    target: PairTarget,
    onDismiss: () -> Unit,
    onConfirm: (nodeId: Int, code: String, label: String, role: Role) -> String?,
) {
    var idText by remember { mutableStateOf(if (target.nodeId > 0) "${target.nodeId}" else "") }
    var code by remember { mutableStateOf("") }
    var label by remember { mutableStateOf(target.suggestedLabel) }
    var role by remember { mutableStateOf(target.role) }
    var problem by remember { mutableStateOf<String?>(null) }
    val codeComplete = PairingCode.parse(code) != null
    val codeDigitsOnly = code.filter { it.isDigit() }.length == 32 &&
        code.none { it.uppercaseChar() in 'A'..'F' }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Emparejar un nodo") },
        text = {
            Column {
                Text(
                    "Introduce el código hexadecimal de 32 caracteres que muestra el nodo.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.height(10.dp))
                TextInput(
                    label = "Código de emparejamiento",
                    value = code,
                    onChange = { code = PairingCode.clean(it) },
                    visualTransformation = PairingCode.groupedTransformation,
                    hint = if (codeComplete) "Completo" else "8 grupos de 4",
                    keyboard = KeyboardType.Ascii,
                    mono = true,
                    isError = code.isNotEmpty() && !codeComplete,
                )
                if (codeDigitsOnly) {
                    Text(
                        "Parece el ID del nodo, no el código hexadecimal.",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                NumberInput(
                    label = "ID del nodo",
                    value = idText,
                    onChange = { idText = it.take(5) },
                    range = "1 a 65534. Debe coincidir con el ID mostrado por el nodo.",
                    decimals = false,
                    signed = false,
                    isError = idText.toIntOrNull()?.let { it !in 1..65534 }
                        ?: idText.isNotEmpty(),
                )
                TextInput(
                    label = "Nombre (opcional)",
                    value = label,
                    onChange = { label = it.take(24) },
                    hint = "Por ejemplo, Collado Alto",
                )
                ChoiceRow(
                    label = "Rol",
                    options = listOf(Role.CAMERA, Role.REPEATER, Role.ROUTER),
                    selected = role,
                    labelOf = { it.label },
                    onSelect = { role = it },
                )
                problem?.let {
                    Spacer(Modifier.height(6.dp))
                    Text(
                        it,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = codeComplete && (idText.toIntOrNull() ?: 0) in 1..65534,
                onClick = { problem = onConfirm(idText.toInt(), code, label, role) },
            ) { Text("Guardar") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
    )
}

@Composable
private fun HostDialog(
    node: SavedNode,
    initial: String,
    onDismiss: () -> Unit,
    onConfirm: (String) -> Unit,
) {
    var host by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Conectar a ${node.title} por Wi-Fi") },
        text = {
            Column {
                Text(
                    "Usa ${HttpTransport.SOFTAP_IP} con el punto de acceso del nodo, " +
                        "o introduce su IP o nombre mDNS en la red local.\n\n" +
                        // Firmware con ALT-02 (docs/config-link.md §4.8): el AP
                        // de una placa virgen va con WPA2.
                        "Si la Wi-Fi del nodo pide contraseña, es su código de alta: " +
                        "el que muestra su pantalla, en mayúsculas y con guiones.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                TextInput(
                    label = "Dirección",
                    value = host,
                    onChange = { host = it.trim() },
                    keyboard = KeyboardType.Uri,
                    mono = true,
                )
            }
        },
        confirmButton = {
            TextButton(
                enabled = host.isNotBlank(),
                onClick = { onConfirm(host) },
            ) { Text("Conectar") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
    )
}

@ScreenPreview
@Composable
private fun NodesScreenPreview() {
    PreviewAppFrame(tab = Tab.NODES, title = "Nodos") {
        NodesScreenContent(
            state = PREVIEW_STATE,
            actions = NodesScreenActions(
                isPaired = { id -> PREVIEW_STATE.saved.any { it.nodeId == id } },
                connectBle = { _, _, _ -> },
                connectHttp = { _, _ -> },
                connectVirginBle = { _, _ -> },
                connectVirginHttp = {},
                pair = { _, _, _, _ -> null },
                forget = {},
            ),
            onOpenNode = {},
            onRequestPermissions = {},
            hasPermissions = true,
            bleAvailable = true,
            bleEnabled = true,
        )
    }
}
