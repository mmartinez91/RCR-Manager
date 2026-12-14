package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Sensors
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.core.NetworkProfile
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

private enum class NetworkPage(val label: String) {
    LOCAL("Redes"),
    PLATFORM("Plataforma"),
    STATS("Resumen"),
}

private enum class NetworkFilter(val label: String) {
    ALL("Todas"),
    ACTIVE("Activa"),
    ESCROWED("Con copia"),
    LOCAL_ONLY("Sin copia"),
}

@Composable
fun ModernNetworksScreen(
    state: UiState,
    vm: AppViewModel,
    onDeploy: () -> Unit,
    createRequested: Boolean = false,
    onCreateConsumed: () -> Unit = {},
) {
    var page by rememberSaveable { mutableStateOf(NetworkPage.LOCAL) }
    var filter by rememberSaveable { mutableStateOf(NetworkFilter.ALL) }
    var creating by remember { mutableStateOf(false) }
    var recovering by remember { mutableStateOf(false) }
    var forgetting by remember { mutableStateOf<NetworkProfile?>(null) }
    var confirmingSelect by remember { mutableStateOf<NetworkProfile?>(null) }

    LaunchedEffect(createRequested) {
        if (createRequested) {
            creating = true
            onCreateConsumed()
        }
    }

    val visibleNetworks = state.networks.filter { network ->
        when (filter) {
            NetworkFilter.ALL -> true
            NetworkFilter.ACTIVE -> network.id == state.activeNetwork?.id
            NetworkFilter.ESCROWED -> network.escrowed
            NetworkFilter.LOCAL_ONLY -> !network.escrowed
        }
    }.sortedByDescending { it.id == state.activeNetwork?.id }

    ScreenList(hasFab = false) {
        item(key = "network-pages") {
            NetworkPageBar(selected = page, onSelect = { page = it })
        }

        when (page) {
            NetworkPage.LOCAL -> {
                item(key = "network-controls") {
                    NetworkControlPanel(
                        active = state.activeNetwork,
                        networkCount = state.networks.size,
                        onDeploy = onDeploy,
                    )
                }
                // Sin ninguna red en el movil, cuatro filtros que filtran nada.
                if (state.networks.isNotEmpty()) {
                    item(key = "network-filters") {
                        NetworkFilterBar(selected = filter, onSelect = { filter = it })
                    }
                }
                if (visibleNetworks.isEmpty()) {
                    item(key = "network-empty") {
                        NetworkEmptyState(
                            hasNetworks = state.networks.isNotEmpty(),
                            platformCount = if (state.platformLoggedIn) {
                                state.remoteNetworks.size
                            } else {
                                0
                            },
                            onCreate = { creating = true },
                            onPlatform = { page = NetworkPage.PLATFORM },
                        )
                    }
                } else {
                    visibleNetworks.forEach { network ->
                        item(key = "network-${network.id}") {
                            NetworkGroupCard(
                                network = network,
                                active = network.id == state.activeNetwork?.id,
                                canEscrow = state.platformLoggedIn && !network.escrowed,
                                onSelect = {
                                    if (network.id != state.activeNetwork?.id) {
                                        confirmingSelect = network
                                    }
                                },
                                onNodes = {
                                    if (network.id == state.activeNetwork?.id) {
                                        onDeploy()
                                    } else {
                                        confirmingSelect = network
                                    }
                                },
                                onEscrow = { vm.escrowNetwork(network.id) },
                                onForget = { forgetting = network },
                            )
                        }
                    }
                }
            }

            NetworkPage.PLATFORM -> {
                item(key = "platform-networks") {
                    PlatformNetworksPanel(
                        state = state,
                        onLogin = { vm.returnToLogin() },
                        onRefresh = { vm.refreshPlatformInventory() },
                        onRecover = { recovering = true },
                    )
                }
            }

            NetworkPage.STATS -> {
                item(key = "network-summary") {
                    NetworkSummaryPanel(state = state, onDeploy = onDeploy)
                }
            }
        }
    }

    if (creating) {
        CreateNetworkDialog(
            canEscrow = state.platformLoggedIn,
            tenantName = state.platformSession?.tenantName ?: "",
            onDismiss = { creating = false },
            onCreate = { name, pass, escrow ->
                creating = false
                vm.createNetwork(name, pass, escrow)
            },
        )
    }

    if (recovering) {
        RecoverNetworkDialog(
            onDismiss = { recovering = false },
            onRecover = { slug, reason ->
                recovering = false
                vm.recoverNetwork(slug, reason)
            },
        )
    }

    confirmingSelect?.let { network ->
        AlertDialog(
            onDismissRequest = { confirmingSelect = null },
            title = { Text("Desplegar en ${network.netName}") },
            text = {
                Text(
                    "Las placas que des de alta a partir de ahora entrarán en esta red.",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.selectNetwork(network.id)
                    confirmingSelect = null
                }) { Text("Seleccionar") }
            },
            dismissButton = {
                TextButton(onClick = { confirmingSelect = null }) { Text("Cancelar") }
            },
        )
    }

    forgetting?.let { network ->
        AlertDialog(
            onDismissRequest = { forgetting = null },
            title = { Text("¿Borrar ${network.netName} de este móvil?") },
            text = {
                Text(
                    if (network.escrowed) {
                        "La copia de la plataforma permite recuperarla. Los nodos no cambian."
                    } else {
                        "Esta red no tiene copia en la plataforma. Su frase no podrá recuperarse."
                    },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.forgetNetwork(network.id)
                    forgetting = null
                }) { Text("Borrar") }
            },
            dismissButton = {
                TextButton(onClick = { forgetting = null }) { Text("Cancelar") }
            },
        )
    }
}

@Composable
private fun NetworkPageBar(selected: NetworkPage, onSelect: (NetworkPage) -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Row(Modifier.padding(4.dp)) {
            NetworkPage.entries.forEach { page ->
                val active = page == selected
                Surface(
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 52.dp)
                        .clickable { onSelect(page) },
                    shape = MaterialTheme.shapes.small,
                    color = if (active) MaterialTheme.colorScheme.surface else Color.Transparent,
                    contentColor = if (active) {
                        MaterialTheme.colorScheme.primary
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Text(page.label, style = MaterialTheme.typography.bodyLarge, maxLines = 1)
                    }
                }
            }
        }
    }
}

@Composable
private fun NetworkControlPanel(
    active: NetworkProfile?,
    networkCount: Int,
    onDeploy: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Column {
            NetworkInfoRow(
                icon = Icons.Outlined.Hub,
                title = "Red de despliegue",
                value = active?.netName ?: "Sin seleccionar",
                severity = if (active == null) Severity.WARN else Severity.OK,
                onClick = if (active == null) null else onDeploy,
            )
            NetworkDivider()
            NetworkInfoRow(
                icon = Icons.Outlined.Sensors,
                title = "Redes disponibles",
                value = networkCount.toString(),
            )
        }
    }
}

@Composable
private fun NetworkFilterBar(selected: NetworkFilter, onSelect: (NetworkFilter) -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        NetworkFilter.entries.forEach { filter ->
            val active = filter == selected
            Surface(
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .clickable { onSelect(filter) },
                shape = MaterialTheme.shapes.small,
                color = if (active) {
                    MaterialTheme.colorScheme.surface
                } else {
                    MaterialTheme.colorScheme.surfaceContainerLow
                },
                contentColor = if (active) {
                    MaterialTheme.colorScheme.primary
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
                border = if (active) {
                    androidx.compose.foundation.BorderStroke(2.dp, MaterialTheme.colorScheme.primary)
                } else {
                    null
                },
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(filter.label, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}

@Composable
private fun NetworkGroupCard(
    network: NetworkProfile,
    active: Boolean,
    canEscrow: Boolean,
    onSelect: () -> Unit,
    onNodes: () -> Unit,
    onEscrow: () -> Unit,
    onForget: () -> Unit,
) {
    var menuOpen by remember(network.id) { mutableStateOf(false) }
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onSelect)
                    .padding(start = 18.dp, top = 14.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    network.netName,
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.weight(1f),
                )
                if (active) {
                    Text(
                        "ACTIVA",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.status.content(Severity.OK),
                    )
                }
                Box {
                    IconButton(onClick = { menuOpen = true }) {
                        Icon(Icons.Filled.MoreVert, contentDescription = "Opciones de la red")
                    }
                    DropdownMenu(
                        expanded = menuOpen,
                        onDismissRequest = { menuOpen = false },
                    ) {
                        if (canEscrow) {
                            DropdownMenuItem(
                                text = { Text("Subir copia") },
                                onClick = {
                                    menuOpen = false
                                    onEscrow()
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = {
                                Text("Borrar", color = MaterialTheme.colorScheme.error)
                            },
                            onClick = {
                                menuOpen = false
                                onForget()
                            },
                        )
                    }
                }
            }
            NetworkInfoRow(
                icon = Icons.Outlined.Fingerprint,
                title = "Huella",
                value = network.netId,
                mono = true,
                onClick = onSelect,
            )
            NetworkDivider()
            NetworkInfoRow(
                icon = Icons.Outlined.Sensors,
                title = "Nodos desplegados",
                value = network.deployedCount.toString(),
                onClick = onNodes,
            )
            NetworkDivider()
            NetworkInfoRow(
                icon = if (network.escrowed) Icons.Outlined.Cloud else Icons.Outlined.CloudOff,
                title = "Copia de seguridad",
                value = if (network.escrowed) "Plataforma" else "Solo en el móvil",
                severity = if (network.escrowed) Severity.OK else Severity.WARN,
                onClick = if (canEscrow) onEscrow else null,
            )
        }
    }
}

@Composable
private fun PlatformNetworksPanel(
    state: UiState,
    onLogin: () -> Unit,
    onRefresh: () -> Unit,
    onRecover: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Column {
            if (!state.platformLoggedIn) {
                Column(Modifier.padding(20.dp)) {
                    Text("Plataforma RCR", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Inicia sesión para consultar y recuperar las redes de tu cuenta.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                    ActionButton(
                        "Iniciar sesión",
                        emphasis = ActionEmphasis.PRIMARY,
                        modifier = Modifier.padding(top = 16.dp),
                    ) { onLogin() }
                }
            } else {
                Row(
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "${state.remoteNetworks.size} redes en la plataforma",
                        style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = onRefresh) { Text("Actualizar") }
                }
                state.remoteNetworks.forEachIndexed { index, network ->
                    if (index > 0) NetworkDivider()
                    NetworkInfoRow(
                        icon = Icons.Outlined.Cloud,
                        title = network.name.ifEmpty { network.slug },
                        supporting = "${network.nodeCount} nodos · ${network.slug}",
                        value = if (network.escrowed) "Recuperable" else "Sin copia",
                        severity = if (network.escrowed) Severity.OK else Severity.WARN,
                        onClick = onRecover,
                    )
                }
                if (state.remoteNetworks.isEmpty()) {
                    Text(
                        "No hay redes disponibles para esta cuenta.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(20.dp),
                    )
                }
                TextButton(
                    onClick = onRecover,
                    modifier = Modifier.align(Alignment.End).padding(8.dp),
                ) { Text("Recuperar una red") }
            }
        }
    }
}

@Composable
private fun NetworkSummaryPanel(state: UiState, onDeploy: () -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Column {
            NetworkInfoRow(
                icon = Icons.Outlined.Hub,
                title = "Redes en el móvil",
                value = state.networks.size.toString(),
            )
            NetworkDivider()
            NetworkInfoRow(
                icon = Icons.Outlined.Sensors,
                title = "Nodos desplegados",
                value = state.networks.sumOf { it.deployedCount }.toString(),
                onClick = if (state.activeNetwork == null) null else onDeploy,
            )
            NetworkDivider()
            NetworkInfoRow(
                icon = Icons.Outlined.Cloud,
                title = "Redes con copia",
                value = state.networks.count { it.escrowed }.toString(),
                severity = if (state.networks.any { !it.escrowed }) {
                    Severity.WARN
                } else {
                    Severity.OK
                },
            )
            NetworkDivider()
            NetworkInfoRow(
                icon = Icons.Outlined.Fingerprint,
                title = "Red activa",
                value = state.activeNetwork?.netName ?: "Ninguna",
                severity = if (state.activeNetwork == null) Severity.NEUTRAL else Severity.OK,
            )
        }
    }
}

@Composable
private fun NetworkEmptyState(
    hasNetworks: Boolean,
    platformCount: Int,
    onCreate: () -> Unit,
    onPlatform: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 24.dp, vertical = 32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(
                if (hasNetworks) "No hay redes en este filtro" else "Todavía no hay redes",
                style = MaterialTheme.typography.titleMedium,
            )
            // Con sesion y redes en la plataforma, "Todavia no hay redes / Crear
            // red" invitaba a crear una red NUEVA (otra clave de malla) cuando
            // lo que hace falta casi siempre es traer la que ya existe.
            Text(
                when {
                    hasNetworks -> "Selecciona otro filtro para verlas."
                    platformCount > 0 -> "La plataforma tiene $platformCount " +
                        (if (platformCount == 1) "red" else "redes") +
                        ". Para dar de alta placas en una de ellas, recupera su clave " +
                        "en este móvil."
                    else -> "Crea una red antes de dar de alta la primera placa."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 6.dp),
            )
            if (!hasNetworks && platformCount > 0) {
                ActionButton(
                    "Ver las redes de la plataforma",
                    emphasis = ActionEmphasis.PRIMARY,
                    modifier = Modifier.padding(top = 16.dp),
                ) { onPlatform() }
                ActionButton(
                    "Crear una red nueva",
                    modifier = Modifier.padding(top = 8.dp),
                ) { onCreate() }
            } else if (!hasNetworks) {
                ActionButton(
                    "Crear red",
                    emphasis = ActionEmphasis.PRIMARY,
                    modifier = Modifier.padding(top = 16.dp),
                ) { onCreate() }
            }
        }
    }
}

/**
 * Fila de dato de esta pantalla: la del sistema, con un icono delante.
 *
 * Era una Row a mano con 18/10/25/26/9/6 dp, `maxLines = 1` en el valor y un
 * punto de color de 9 dp para el estado. Los tres eran problemas: truncar el
 * valor de una huella ensena un dato equivocado, el punto decia el estado
 * solo con color, y el conjunto no coincidia con la fila de las otras once
 * pantallas. Se conserva la firma; por dentro es DataRow.
 */
@Composable
private fun NetworkInfoRow(
    icon: ImageVector,
    title: String,
    value: String,
    supporting: String? = null,
    severity: Severity = Severity.NEUTRAL,
    mono: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    DataRow(
        label = title,
        value = value,
        severity = severity,
        mono = mono,
        supporting = supporting,
        leading = {
            Icon(
                icon,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.secondary,
                modifier = Modifier.size(Sp.icon),
            )
        },
        trailing = if (onClick == null) {
            null
        } else {
            {
                Icon(
                    Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        onClick = onClick,
    )
}

@Composable
private fun NetworkDivider() {
    HorizontalDivider(
        modifier = Modifier.padding(horizontal = 18.dp),
        color = MaterialTheme.colorScheme.outlineVariant,
    )
}
