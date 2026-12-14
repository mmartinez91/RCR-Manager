package io.github.mmartinez91.rcr.ui

import io.github.mmartinez91.rcr.ui.theme.status
import io.github.mmartinez91.rcr.ui.theme.Severity
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.AccountCircle
import androidx.compose.material.icons.outlined.CloudSync
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Inventory2
import androidx.compose.material.icons.outlined.CellTower
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Router
import androidx.compose.material.icons.outlined.Sensors
import androidx.compose.material.icons.outlined.SpaceDashboard
import androidx.compose.material3.Badge
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

internal enum class SettingsPane(val title: String, val icon: ImageVector) {
    MENU("Configuración", Icons.Outlined.Settings),
    SUMMARY("Resumen", Icons.Outlined.SpaceDashboard),
    NETWORKS("Redes", Icons.Outlined.Hub),
    NODES("Nodos", Icons.Outlined.Sensors),
    LORAWAN("LoRaWAN", Icons.Outlined.CellTower),
    LOCAL("Conectividad local", Icons.Outlined.Router),
    ACCOUNT("Cuenta RCR", Icons.Outlined.AccountCircle),
    SYNC("Sincronización", Icons.Outlined.CloudSync),
    INVENTORY("Inventario/VaultKey", Icons.Outlined.Inventory2),
    ALARMS("Gestor Alarmas", Icons.Outlined.NotificationsActive),
    SYSTEM("Sistema", Icons.Outlined.Settings),
    USERS("Usuarios", Icons.Outlined.Group),
    INFO("Información del sistema", Icons.Outlined.Info),
}

internal data class SettingsEntry(
    val title: String,
    val icon: ImageVector,
    val badge: Int = 0,
    /** Una linea de resumen bajo el titulo: lo que hay dentro sin entrar. */
    val subtitle: String? = null,
    val onClick: () -> Unit,
)

@Composable
fun SettingsScreen(state: UiState, vm: AppViewModel, onOpenTab: (Tab) -> Unit) {
    var pane by rememberSaveable { mutableStateOf(SettingsPane.MENU) }
    BackHandler(enabled = pane != SettingsPane.MENU) { pane = SettingsPane.MENU }
    if (pane == SettingsPane.MENU) {
        SettingsMenu(state) { pane = it }
    } else {
        // Each destination owns its scroll/form state; never reuse a previous pane's items.
        androidx.compose.runtime.key(pane, state.platformSession) {
            when (pane) {
                SettingsPane.LORAWAN, SettingsPane.USERS, SettingsPane.ALARMS ->
                    RemoteSettingsScreen(pane, state, vm) { pane = SettingsPane.MENU }
                else -> ScreenList(hasFab = false) {
                    item(key = "settings-header") {
                        SettingsDetailHeader(pane.title) { pane = SettingsPane.MENU }
                    }
                    when (pane) {
                        SettingsPane.SUMMARY -> platformItems(state, vm)
                        SettingsPane.ACCOUNT -> platformItems(state, vm, PlatformSection.ACCOUNT)
                        SettingsPane.SYNC -> platformItems(state, vm, PlatformSection.SYNC)
                        SettingsPane.INVENTORY -> {
                            platformItems(state, vm, PlatformSection.INVENTORY)
                            item {
                                SectionCard("VaultKey", subtitle = "Custodia de claves de red y emparejamientos de este móvil.") {
                                    DataRow("Nodos guardados", state.saved.size.toString())
                                    DataRow("Redes con copia en plataforma", state.networks.count { it.escrowed }.toString())
                                    Text("Desde Redes puedes custodiar y recuperar claves con los permisos de tu cuenta.")
                                    ActionButton("Gestionar claves de red") { onOpenTab(Tab.NETWORKS) }
                                    if (!state.platformLoggedIn) {
                                        ActionButton("Iniciar sesión para consultar inventario") { vm.returnToLogin() }
                                    }
                                }
                            }
                        }
                        SettingsPane.NETWORKS -> item {
                            SectionCard("Configuración de redes", subtitle = "Crea redes de malla, elige la red activa y gestiona sus claves.") {
                                DataRow("Redes en el móvil", state.networks.size.toString())
                                DataRow("Red activa", state.activeNetwork?.netName ?: "Sin seleccionar")
                                ActionButton("Gestionar redes de malla") { onOpenTab(Tab.NETWORKS) }
                                ActionButton("Configurar LoRaWAN") { pane = SettingsPane.LORAWAN }
                            }
                        }
                        SettingsPane.NODES -> item {
                            SectionCard("Configuración de nodos", subtitle = "Selecciona y conecta un nodo para editar identidad, radio, posición, cámaras y conexión a plataforma.") {
                                DataRow("Guardados", state.saved.size.toString())
                                DataRow("Detectados", state.discovered.size.toString())
                                DataRow("Conexión", state.connected?.transportLabel ?: "Sin nodo conectado")
                                ActionButton("Seleccionar nodo") { onOpenTab(Tab.NODES) }
                            }
                        }
                        SettingsPane.LOCAL -> item { LocalConnectionSettings(state, vm, onOpenTab) }
                        SettingsPane.SYSTEM -> item { AppSystemSettings() }
                        SettingsPane.INFO -> item { SystemInformation(state) }
                        else -> Unit
                    }
                }
            }
        }
    }
    CreatedUserCredentialDialog(state.createdUserCredential, vm::acknowledgeUserCredential)
}

@Composable
private fun SettingsMenu(state: UiState, onOpen: (SettingsPane) -> Unit) {
    val groups = listOf(
        listOf(SettingsPane.SUMMARY),
        listOf(SettingsPane.NETWORKS, SettingsPane.NODES, SettingsPane.LORAWAN),
        listOf(SettingsPane.LOCAL),
        listOf(SettingsPane.ACCOUNT, SettingsPane.SYNC, SettingsPane.INVENTORY),
        listOf(SettingsPane.ALARMS, SettingsPane.SYSTEM, SettingsPane.USERS),
        listOf(SettingsPane.INFO),
    )
    ScreenList(hasFab = false) {
        items(groups) { group ->
            SettingsMenuGroup(group.map { destination ->
                SettingsEntry(destination.title, destination.icon,
                    badge = if (destination == SettingsPane.SYNC) state.pendingCount else 0,
                    onClick = { onOpen(destination) })
            })
        }
    }
}
@Composable
internal fun SettingsMenuGroup(entries: List<SettingsEntry>) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        tonalElevation = 0.dp,
    ) {
        Column {
            entries.forEachIndexed { index, entry ->
                SettingsMenuRow(entry)
                if (index < entries.lastIndex) {
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = 18.dp),
                        color = MaterialTheme.colorScheme.outlineVariant,
                    )
                }
            }
        }
    }
}

@Composable
private fun SettingsMenuRow(entry: SettingsEntry) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 68.dp)
            .clickable(onClick = entry.onClick)
            .padding(horizontal = 18.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = entry.icon,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.secondary,
            modifier = Modifier.size(24.dp),
        )
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(
                text = entry.title,
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (entry.subtitle != null) {
                Text(
                    text = entry.subtitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        if (entry.badge > 0) {
            Badge(
                containerColor = MaterialTheme.status.container(Severity.WARN),
                contentColor = MaterialTheme.status.onContainer(Severity.WARN),
                modifier = Modifier.padding(end = 10.dp),
            ) {
                Text(entry.badge.toString())
            }
        }
        Icon(
            imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(30.dp),
        )
    }
}

@Composable
internal fun SettingsDetailHeader(
    title: String,
    backLabel: String = "Volver a configuración",
    onBack: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(onClick = onBack)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Filled.ArrowBack,
            contentDescription = backLabel,
            tint = MaterialTheme.colorScheme.secondary,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
}

@ScreenPreview
@Composable
private fun SettingsScreenPreview() {
    PreviewAppFrame(tab = Tab.SETTINGS, title = "Configuración") {
        SettingsMenu(state = PREVIEW_STATE, onOpen = {})
    }
}



