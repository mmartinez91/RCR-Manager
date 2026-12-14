package io.github.mmartinez91.rcr.ui

import androidx.activity.compose.BackHandler
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material.icons.outlined.Dashboard
import androidx.compose.material.icons.outlined.Insights
import androidx.compose.material.icons.outlined.NetworkCheck
import androidx.compose.material.icons.outlined.Place
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.graphics.vector.ImageVector
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Sp
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.core.CamCalib
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.core.FixSource
import io.github.mmartinez91.rcr.core.MeshInfo
import io.github.mmartinez91.rcr.core.NodeSettings
import io.github.mmartinez91.rcr.core.Provisioning
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.core.Site
import io.github.mmartinez91.rcr.core.Status
import io.github.mmartinez91.rcr.core.TransportKind
import io.github.mmartinez91.rcr.util.Bearing
import io.github.mmartinez91.rcr.util.CompassReader
import io.github.mmartinez91.rcr.util.GpsFix
import io.github.mmartinez91.rcr.util.GpsReader
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.NodeTabs
import io.github.mmartinez91.rcr.ui.theme.Motion
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState
import org.json.JSONObject

/**
 * Las pestanas de la ficha, al estilo de la ficha de dispositivo de UniFi:
 * pocas, fijas y con icono.
 *
 * Eran siete (Estado, Posicion, Camaras, Datos, Ajustes, Provision,
 * Acciones) y no cabian: la quinta salia cortada y las dos ultimas no se
 * veian sin desplazar. Ademas mezclaban lo de todos los dias con lo de una
 * vez: "Reiniciar el nodo" compartia pestana con "Ver quien me oye".
 *
 *   Resumen    salud del nodo (antes Estado)
 *   Pruebas    puesta en marcha, vecinos, alarma de prueba: lo que se repite
 *   Ubicacion  posicion y, si es camara, la calibracion de sus camaras
 *   Datos      sensores del puerto RS-485
 *   Ajustes    lista de apartados con su propia pantalla: nodo y radio,
 *              conexion a la plataforma y mantenimiento
 */
private enum class NodeTab(val title: String, val icon: ImageVector) {
    RESUMEN("Resumen", Icons.Outlined.Dashboard),
    PRUEBAS("Pruebas", Icons.Outlined.NetworkCheck),
    UBICACION("Ubicación", Icons.Outlined.Place),
    DATOS("Datos", Icons.Outlined.Insights),
    AJUSTES("Ajustes", Icons.Outlined.Settings),
}

private enum class NodeSettingsPane(val title: String, val icon: ImageVector, val summary: String) {
    NODO(
        "Nodo y radio", Icons.Outlined.Tune,
        "Nombre, rol, red de malla, radio, cadencias y pantalla",
    ),
    PLATAFORMA(
        "Conexión a la plataforma", Icons.Outlined.CloudUpload,
        "WiFi del nodo, salida a la plataforma y cámara térmica",
    ),
    MANTENIMIENTO(
        "Mantenimiento", Icons.Outlined.Build,
        "Acceso remoto, guardar, valores de fábrica y reinicio",
    ),
}

@Composable
fun NodeScreen(state: UiState, vm: AppViewModel, hasLocationPermission: Boolean) {
    val connected = state.connected ?: return
    var tab by rememberSaveable { mutableStateOf(NodeTab.RESUMEN) }
    // Apartado abierto dentro de Ajustes; null = la lista de apartados.
    var pane by rememberSaveable { mutableStateOf<NodeSettingsPane?>(null) }
    var verCamaras by rememberSaveable { mutableStateOf(false) }
    val esCamara = (connected.snapshot.status?.role ?: connected.hello.role).code == 0

    // Atras del sistema dentro de un apartado vuelve a la lista de apartados,
    // como la flecha de su cabecera. Fuera de Ajustes lo atiende MainActivity.
    BackHandler(enabled = tab == NodeTab.AJUSTES && pane != null) { pane = null }

    Column(Modifier.fillMaxWidth()) {
        NodeTabs(
            titles = NodeTab.entries.map { it.title },
            icons = NodeTab.entries.map { it.icon },
            selected = tab.ordinal,
            onSelect = { i ->
                val nueva = NodeTab.entries[i]
                // Tocar Ajustes estando ya en Ajustes vuelve a su lista.
                if (nueva == NodeTab.AJUSTES && tab == NodeTab.AJUSTES) pane = null
                tab = nueva
            },
        )
        // FUNDIDO de 120 ms, no deslizamiento: la puesta en marcha real es
        // Resumen<->Pruebas una docena de veces seguidas, y el tecnico no
        // esta mirando la animacion, esta esperando a que pase. Sin
        // SizeTransform: el fundido no mueve nada bajo el dedo.
        AnimatedContent(
            targetState = tab,
            transitionSpec = {
                fadeIn(tween(Motion.Fast)) togetherWith fadeOut(tween(Motion.Fast))
            },
            label = "pestanas",
        ) { current ->
            when (current) {
                NodeTab.RESUMEN -> StatusTab(
                    status = connected.snapshot.status,
                    site = connected.snapshot.site,
                    mesh = connected.snapshot.mesh,
                    transport = connected.transportLabel,
                    hello = connected.hello,
                    busy = state.busy,
                    onRefresh = vm::refresh,
                    onDisconnect = vm::disconnect,
                )
                NodeTab.PRUEBAS -> ActionsTab(state, vm, ActionsPart.PRUEBAS)
                NodeTab.UBICACION -> Column {
                    if (esCamara) {
                        SubSelector(
                            options = listOf("Posición", "Cámaras"),
                            selected = if (verCamaras) 1 else 0,
                            onSelect = { verCamaras = it == 1 },
                        )
                    }
                    if (esCamara && verCamaras) {
                        CamerasTab(connected.snapshot.cams, connected.snapshot.site, vm)
                    } else {
                        PositionTab(connected.snapshot.site, vm, hasLocationPermission)
                    }
                }
                NodeTab.DATOS -> DatosTab(connected.snapshot.datos, connected.snapshot.lecturas,
                    state.busy != null, vm)
                NodeTab.AJUSTES -> when (pane) {
                    null -> NodeSettingsMenu { pane = it }
                    else -> Column {
                        SettingsDetailHeader(pane!!.title, backLabel = "Volver a ajustes del nodo") {
                            pane = null
                        }
                        when (pane!!) {
                            NodeSettingsPane.NODO -> SettingsTab(
                                connected.snapshot.settings,
                                connected.snapshot.mesh,
                                // El rol de verdad esta en status, no en settings:
                                // ver el comentario de la tarjeta "Tipo de nodo".
                                connected.snapshot.status,
                                vm,
                            )
                            NodeSettingsPane.PLATAFORMA -> ProvisioningTab(connected.snapshot.prov, vm)
                            NodeSettingsPane.MANTENIMIENTO ->
                                ActionsTab(state, vm, ActionsPart.MANTENIMIENTO)
                        }
                    }
                }
            }
        }
    }
}

/** La lista de apartados de Ajustes: fila con icono, resumen y flecha. */
@Composable
private fun NodeSettingsMenu(onOpen: (NodeSettingsPane) -> Unit) {
    ScreenList(hasFab = false) {
        item {
            SettingsMenuGroup(
                NodeSettingsPane.entries.map { p ->
                    SettingsEntry(p.title, p.icon, subtitle = p.summary, onClick = { onOpen(p) })
                },
            )
        }
    }
}

/** Selector de dos o tres vistas dentro de una pestana (Posicion | Camaras). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SubSelector(options: List<String>, selected: Int, onSelect: (Int) -> Unit) {
    SingleChoiceSegmentedButtonRow(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = Sp.gutter, vertical = Sp.hair),
    ) {
        options.forEachIndexed { i, label ->
            SegmentedButton(
                selected = i == selected,
                onClick = { onSelect(i) },
                shape = SegmentedButtonDefaults.itemShape(index = i, count = options.size),
            ) { Text(label) }
        }
    }
}

@ScreenPreview
@Composable
private fun NodeScreenPreview() {
    PreviewAppFrame(
        tab = Tab.NODES,
        title = "CAM-1",
        subtitle = "Bluetooth · -62 dBm",
        detail = true,
    ) {
        Column(Modifier.fillMaxWidth()) {
            NodeTabs(
                titles = NodeTab.entries.map { it.title },
                icons = NodeTab.entries.map { it.icon },
                selected = 0,
                onSelect = {},
            )
            StatusTab(
                status = PREVIEW_STATUS,
                site = PREVIEW_SITE,
                mesh = PREVIEW_MESH,
                transport = "Bluetooth · -62 dBm",
                hello = PREVIEW_HELLO,
                busy = null,
                onRefresh = {},
                onDisconnect = {},
            )
        }
    }
}

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
