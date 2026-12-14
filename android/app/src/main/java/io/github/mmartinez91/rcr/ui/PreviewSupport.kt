package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Sensors
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.core.FixSource
import io.github.mmartinez91.rcr.core.Hello
import io.github.mmartinez91.rcr.core.MeshInfo
import io.github.mmartinez91.rcr.core.NetworkProfile
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.core.Site
import io.github.mmartinez91.rcr.core.Status
import io.github.mmartinez91.rcr.core.TransportKind
import io.github.mmartinez91.rcr.data.SavedNeighbor
import io.github.mmartinez91.rcr.data.SavedNode
import io.github.mmartinez91.rcr.platform.PlatformRole
import io.github.mmartinez91.rcr.platform.PlatformSession
import io.github.mmartinez91.rcr.transport.DiscoveredNode
import io.github.mmartinez91.rcr.ui.components.PrimaryAction
import io.github.mmartinez91.rcr.ui.theme.RcrYellow
import io.github.mmartinez91.rcr.vm.UiState

/** Una sola pantalla de móvil: la galería conserva aparte sus variantes de componente. */
@Preview(
    name = "Pantalla completa",
    showBackground = true,
    showSystemUi = true,
    widthDp = 412,
    heightDp = 915,
)
annotation class ScreenPreview

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PreviewAppFrame(
    tab: Tab,
    title: String,
    subtitle: String? = null,
    detail: Boolean = false,
    pendingCount: Int = PREVIEW_STATE.pendingCount,
    nodeCount: Int = PREVIEW_STATE.discovered.count { it.looksVirgin },
    content: @Composable () -> Unit,
) {
    val flatSection = !detail && (
        tab == Tab.SETTINGS || tab == Tab.NODES || tab == Tab.NETWORKS
    )
    RcrTheme {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.surface,
            topBar = {
                Column {
                    TopAppBar(
                        colors = TopAppBarDefaults.topAppBarColors(
                            containerColor = MaterialTheme.colorScheme.surface,
                            titleContentColor = MaterialTheme.colorScheme.primary,
                            navigationIconContentColor = MaterialTheme.colorScheme.primary,
                        ),
                        title = {
                            Column {
                                Text(
                                    title,
                                    style = MaterialTheme.typography.titleLarge,
                                    textAlign = if (flatSection) TextAlign.Center else TextAlign.Start,
                                    modifier = if (flatSection) Modifier.fillMaxWidth() else Modifier,
                                )
                                if (subtitle != null) {
                                    Text(
                                        subtitle,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                        },
                        navigationIcon = {
                            if (detail) {
                                IconButton(onClick = {}) {
                                    Icon(
                                        Icons.AutoMirrored.Filled.ArrowBack,
                                        contentDescription = "Atrás",
                                    )
                                }
                            }
                        },
                        actions = {
                            if (!detail && tab == Tab.NODES) {
                                IconButton(onClick = {}) {
                                    Icon(Icons.Filled.Search, contentDescription = "Buscar nodos")
                                }
                                Surface(
                                    shape = CircleShape,
                                    color = MaterialTheme.colorScheme.secondaryContainer,
                                    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
                                    modifier = Modifier.size(36.dp),
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Text("4")
                                    }
                                }
                            }
                        },
                    )
                    if (!flatSection) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(3.dp)
                                .background(
                                    Brush.horizontalGradient(
                                        listOf(
                                            MaterialTheme.colorScheme.primary,
                                            MaterialTheme.colorScheme.secondaryContainer,
                                            RcrYellow,
                                        ),
                                    ),
                                ),
                        )
                    }
                }
            },
            bottomBar = {
                BottomNav(
                    current = tab,
                    onSelect = {},
                    pendingCount = pendingCount,
                    nodeCount = nodeCount,
                    enabled = true,
                )
            },
            floatingActionButton = {
                when {
                    !detail && tab == Tab.HOME -> PrimaryAction(
                        text = "Buscar nodos",
                        icon = Icons.Filled.Sensors,
                        onClick = {},
                    )
                    !detail && tab == Tab.SETTINGS && pendingCount > 0 -> PrimaryAction(
                        text = "Subir ahora",
                        icon = Icons.Filled.CloudUpload,
                        onClick = {},
                        badge = pendingCount,
                    )
                }
            },
        ) { padding ->
            Box(
                Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .background(
                        Brush.verticalGradient(
                            if (flatSection) {
                                listOf(
                                    MaterialTheme.colorScheme.surface,
                                    MaterialTheme.colorScheme.surface,
                                )
                            } else {
                                listOf(
                                    MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                                    MaterialTheme.colorScheme.surface.copy(alpha = 0f),
                                    MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.10f),
                                )
                            },
                        ),
                    ),
            ) {
                content()
            }
        }
    }
}

private val previewNow = System.currentTimeMillis()

internal val PREVIEW_NETWORK = NetworkProfile(
    id = "sierra-norte-b98d",
    netName = "Sierra-Norte",
    netId = "B98D",
    tenant = "ajuntament-montseny",
    tenantName = "Ajuntament del Montseny",
    usedIds = listOf(1, 2, 3),
    escrowed = true,
)

internal val PREVIEW_NODES = listOf(
    SavedNode(
        nodeId = 1,
        label = "Turó de l'Home",
        role = Role.CAMERA.code,
        bleAddress = "D4:3A:2C:71:10:01",
        host = "192.168.4.1",
        lastSeenAt = previewNow - 42_000,
        lat = 41.7764,
        lon = 2.4341,
        towerM = 12.0,
        positionAt = previewNow - 86_400_000,
        neighbors = listOf(
            SavedNeighbor(2, -76, true, -79, 2, -68, -91, previewNow - 65_000),
        ),
    ),
    SavedNode(
        nodeId = 2,
        label = "Coll de Santa Helena",
        role = Role.REPEATER.code,
        bleAddress = "D4:3A:2C:71:10:02",
        lastSeenAt = previewNow - 95_000,
        lat = 41.7871,
        lon = 2.4516,
        towerM = 8.0,
        positionAt = previewNow - 172_800_000,
        neighbors = listOf(
            SavedNeighbor(1, -79, true, -76, 1, -70, -94, previewNow - 65_000),
            SavedNeighbor(3, -88, true, -84, 1, -81, -99, previewNow - 120_000),
        ),
    ),
    SavedNode(
        nodeId = 3,
        label = "Router Fogars",
        role = Role.ROUTER.code,
        host = "10.42.0.31",
        lastSeenAt = previewNow - 310_000,
    ),
)

internal val PREVIEW_STATE = UiState(
    saved = PREVIEW_NODES,
    discovered = listOf(
        DiscoveredNode(
            kind = TransportKind.BLE,
            address = "D4:3A:2C:71:10:01",
            advertisedName = "RCR-CAM-1",
            nodeId = 1,
            role = Role.CAMERA,
            rssi = -62,
            batteryPct = 84,
        ),
        DiscoveredNode(
            kind = TransportKind.WIFI,
            address = "10.42.0.31",
            advertisedName = "router-fogars",
            nodeId = 3,
            role = Role.ROUTER,
            batteryPct = 97,
        ),
        DiscoveredNode(
            kind = TransportKind.BLE,
            address = "D4:3A:2C:71:10:7F",
            advertisedName = "RCR-S/I-0",
            looksVirgin = true,
            rssi = -54,
        ),
    ),
    pendingCount = 2,
    accessGranted = true,
    platformUser = "tecnico@example.org",
    platformLoggedIn = true,
    platformSession = PlatformSession(
        email = "tecnico@example.org",
        tenantSlug = "ajuntament-montseny",
        tenantName = "Ajuntament del Montseny",
        role = PlatformRole.INSTALLER,
        staff = false,
    ),
    networks = listOf(PREVIEW_NETWORK),
    activeNetwork = PREVIEW_NETWORK,
)

internal val PREVIEW_HELLO = Hello(
    proto = 1,
    id = 1,
    role = Role.CAMERA,
    name = "Turó de l'Home",
    fw = "v2-2026.08",
    challenge = ByteArray(8),
)

internal val PREVIEW_STATUS = Status(
    id = 1,
    role = Role.CAMERA,
    roleName = "CAM",
    name = "Turó de l'Home",
    fw = "v2-2026.08",
    rcrVersion = 2,
    uptimeMin = 4321,
    bootCount = 12,
    batteryPct = 84,
    batteryMv = 4020,
    dutyPermille = 31,
    dutyRemainingS = 612,
    neighbors = 2,
    rxValid = 1840,
    txCount = 902,
    lastRssiDbm = -71,
    heapFreeKb = 142,
    cameras = 2,
    camOnlineMask = 3,
    netId = "B98D",
    netName = "Sierra-Norte",
)

internal val PREVIEW_SITE = Site(
    lat = 41.7764,
    lon = 2.4341,
    altM = 1706,
    towerM = 12.0,
    fixSource = FixSource.AVERAGED,
    hAccM = 3,
    setAtEpoch = 1_788_088_640,
    name = "Turó de l'Home",
)

internal val PREVIEW_MESH = MeshInfo(
    netName = "Sierra-Norte",
    netId = "B98D",
    customKey = true,
    kdf = "PBKDF2-HMAC-SHA256",
    kdfIters = 10_000,
    kdfSalt = "RCR-MESH:Sierra-Norte",
)
