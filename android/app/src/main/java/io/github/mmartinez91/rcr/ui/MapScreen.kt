package io.github.mmartinez91.rcr.ui

import io.github.mmartinez91.rcr.ui.theme.NodeHealth
import android.graphics.DashPathEffect
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.view.MotionEvent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.LocationOff
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.data.SavedNode
import io.github.mmartinez91.rcr.platform.PlatformClient.RemoteNode
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.CollapsibleCard
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.EmptyState
import io.github.mmartinez91.rcr.ui.components.HeroCard
import io.github.mmartinez91.rcr.ui.components.NodeListItem
import io.github.mmartinez91.rcr.ui.components.RoleMarker
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.components.StatusChip
import io.github.mmartinez91.rcr.ui.components.mark
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState
import org.osmdroid.config.Configuration
import org.osmdroid.events.MapEventsReceiver
import org.osmdroid.tileprovider.tilesource.TileSourceFactory
import org.osmdroid.util.BoundingBox
import org.osmdroid.util.GeoPoint
import org.osmdroid.views.CustomZoomButtonsController
import org.osmdroid.views.MapView
import org.osmdroid.views.overlay.CopyrightOverlay
import org.osmdroid.views.overlay.MapEventsOverlay
import org.osmdroid.views.overlay.Marker
import org.osmdroid.views.overlay.Polyline
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.roundToInt

private enum class NodeContactState(
    val label: String,
    val severity: Severity,
) {
    CURRENT("Al día", Severity.OK),
    // Llama a su hora pero la plataforma tiene algo que decir de el.
    WARNING("Con avisos", Severity.WARN),
    DELAYED("Refresco retrasado", Severity.WARN),
    ALARM("En alarma", Severity.DANGER),
    DOWN("Se asume caído", Severity.DANGER),
    UNKNOWN("Sin datos de estado", Severity.NEUTRAL),
}

private data class NodeContact(
    val state: NodeContactState,
    val lastSeenAt: Long = 0,
)

internal data class MapScreenActions(
    val connectBle: (Int, String, String) -> Unit,
    val connectHttp: (Int, String) -> Unit,
)

/**
 * La plataforma es la única fuente que vigila continuamente. En invitado,
 * una ficha guardada hace meses no demuestra que el nodo esté caído: sólo se
 * marca verde si está conectado o acaba de aparecer en un escaneo; el resto
 * queda neutro hasta disponer de telemetría.
 */
private fun contactosDeNodos(
    state: UiState,
    nodes: List<SavedNode>,
    now: Long,
): Map<Int, NodeContact> {
    val activeNetwork = state.activeNetwork?.id

    fun remoteFor(nodeId: Int): RemoteNode? {
        val candidates = state.remoteNodes.filter { it.id == nodeId }
        return if (activeNetwork != null) {
            candidates.singleOrNull { it.network == activeNetwork }
        } else {
            candidates.singleOrNull()
        }
    }

    return nodes.associate { node ->
        val remote = remoteFor(node.nodeId)
        val contact = when {
            remote?.lifecycle == "planned" || remote?.lifecycle == "maintenance" -> {
                NodeContact(NodeContactState.UNKNOWN, remote.lastSeenAt)
            }
            remote != null -> {
                val age = if (remote.lastSeenAt > 0) {
                    (now - remote.lastSeenAt).coerceAtLeast(0L)
                } else {
                    Long.MAX_VALUE
                }
                val offlineAfter = remote.offlineAfterMs
                    .coerceAtLeast(remote.refreshAfterMs)
                // Una alarma abierta manda sobre todo lo demas: el nodo
                // puede estar llamando a su hora y tener un fuego delante.
                val status = when {
                    NodeHealth.of(remote.level) == NodeHealth.ALARM -> NodeContactState.ALARM
                    remote.level == "offline" || age > offlineAfter -> NodeContactState.DOWN
                    age > remote.refreshAfterMs -> NodeContactState.DELAYED
                    NodeHealth.of(remote.level) == NodeHealth.WARN -> NodeContactState.WARNING
                    else -> NodeContactState.CURRENT
                }
                NodeContact(status, remote.lastSeenAt)
            }
            state.connected?.hello?.id == node.nodeId ||
                state.discovered.any { it.nodeId == node.nodeId } -> {
                NodeContact(NodeContactState.CURRENT, now)
            }
            else -> NodeContact(NodeContactState.UNKNOWN)
        }
        node.nodeId to contact
    }
}

/**
 * Mapa cartográfico de la red con teselas OpenStreetMap y marcadores nativos.
 * Las teselas visitadas quedan en la caché del visor para poder volver a la
 * zona sin cobertura; las coordenadas y la ficha de cada nodo siguen siendo
 * datos locales de la app.
 *
 * LAS COORDENADAS SON LAS ÚLTIMAS LEÍDAS, y llevan fecha por eso. La posición
 * de verdad vive en el nodo, la plataforma tiene su propia copia, y esta es una
 * tercera. Un croquis dibujado con datos de hace tres meses sin decir que son
 * de hace tres meses es peor que no tener croquis.
 */
@Composable
fun MapScreen(state: UiState, vm: AppViewModel, onOpenNode: () -> Unit) {
    // `onOpenNode` se conserva en la firma (MainActivity la cablea), pero la
    // ficha se abre conectando y MainActivity navega al observar sessionId.
    MapScreenContent(
        state = state,
        actions = MapScreenActions(
            connectBle = vm::connectBle,
            connectHttp = vm::connectHttp,
        ),
    )
}

/** Rol de /api/overview ("sensor", "repeater", "router") al codigo del firmware. */
private fun rolDePlataforma(role: String): Int = when (role) {
    "sensor" -> Role.CAMERA.code
    "repeater" -> Role.REPEATER.code
    "router" -> Role.ROUTER.code
    else -> Role.UNSET.code
}

@Composable
internal fun MapScreenContent(
    state: UiState,
    actions: MapScreenActions,
) {
    // El mapa es de la RED, no de este movil: antes solo dibujaba los nodos
    // emparejados aqui, y un router dado de alta desde otro movil o desde el
    // panel no salia ni en el mapa ni en "Sin posición". Los que solo conoce
    // la plataforma entran con su copia de la posicion (si la tiene).
    val ahora = System.currentTimeMillis()
    val soloPlataforma = state.remoteNodes
        .filter { r -> state.saved.none { it.nodeId == r.id } }
        .distinctBy { it.id }
        .map { r ->
            val conCoordenadas = r.lat != null && r.lon != null
            SavedNode(
                nodeId = r.id,
                label = r.name,
                role = rolDePlataforma(r.role),
                lat = r.lat ?: 0.0,
                lon = r.lon ?: 0.0,
                // La copia vigente de la plataforma, no una lectura vieja.
                positionAt = if (conCoordenadas) ahora else 0,
            )
        }
    val idsSoloPlataforma = soloPlataforma.map { it.nodeId }.toSet()
    val todos = state.saved + soloPlataforma
    val conPos = todos.filter { it.hasPosition }
    val sinPos = todos.filter { !it.hasPosition }
    val enlaces = remember(state.saved) { enlacesDeRadio(state.saved) }
    val contactos = contactosDeNodos(state, todos, ahora)
    val hasKnownNetwork = state.activeNetwork != null ||
        state.networks.isNotEmpty() || state.remoteNetworks.isNotEmpty()
    val hasKnownNodes = state.saved.isNotEmpty() || state.remoteNodes.isNotEmpty()
    var selected by remember { mutableStateOf<Int?>(null) }
    var selectedLink by remember { mutableStateOf<MeshLink?>(null) }
    // Dos o más nodos dentro del radio del dedo: se pregunta, no se adivina.
    var candidatos by remember { mutableStateOf<List<Int>>(emptyList()) }

    ScreenList(hasFab = false) {
        if (conPos.isNotEmpty()) {
            item {
                HeroCard(
                    title = "Mapa de la red",
                    subtitle = "La forma identifica el equipo y el color indica su estado.",
                ) {
                    RealNodeMap(
                        nodes = conPos,
                        links = enlaces,
                        contacts = contactos,
                        selected = selected,
                        onSelect = {
                            selected = if (selected == it) null else it
                            selectedLink = null
                            candidatos = emptyList()
                        },
                        onSelectLink = {
                            selectedLink = it
                            selected = null
                            candidatos = emptyList()
                        },
                        onTapEmpty = {
                            selected = null
                            selectedLink = null
                            candidatos = emptyList()
                        },
                    )
                    Spacer(Modifier.height(Sp.xs))
                    Leyenda(
                        enlaces,
                        conPos.map {
                            contactos[it.nodeId]?.state ?: NodeContactState.UNKNOWN
                        },
                    )
                }
            }
        } else {
            item {
                EmptyState(
                    icon = Icons.Filled.LocationOff,
                    title = when {
                        !hasKnownNetwork -> "Todavía no hay una red que mostrar"
                        !hasKnownNodes -> "Esta red todavía no tiene nodos"
                        else -> "Los nodos todavía no tienen posición"
                    },
                    body = when {
                        !hasKnownNetwork ->
                            "Crea o selecciona una red. El mapa aparecerá cuando tenga nodos con coordenadas."
                        !hasKnownNodes ->
                            "Añade el primer nodo a la red para empezar a construir su mapa."
                        else ->
                            "Conecta con un nodo y lee sus coordenadas para poder situarlo."
                    },
                )
            }
        }

        selectedLink?.let { link ->
            item { FichaDelEnlace(link) }
        }

        if (candidatos.isNotEmpty()) {
            item {
                SectionCard(
                    title = "Varios nodos juntos",
                    subtitle = "Bajo el dedo cayó más de uno. Elige cuál.",
                ) {
                    candidatos.forEach { id ->
                        conPos.firstOrNull { it.nodeId == id }?.let { n ->
                            NodeListItem(
                                title = n.title,
                                subtitle = n.roleEnum.label,
                                mark = n.roleEnum.mark(),
                                onClick = {
                                    selected = n.nodeId
                                    candidatos = emptyList()
                                },
                            )
                        }
                    }
                }
            }
        }

        selected?.let { id ->
            conPos.firstOrNull { it.nodeId == id }?.let { n ->
                item { FichaDelTocado(n, contactos[n.nodeId], actions) }
                item { EnlacesDelNodo(n, state.saved) }
            }
        }

        if (state.saved.isNotEmpty() && state.saved.all { it.neighbors.isEmpty() }) {
            item {
                SectionCard(
                    title = "Topología pendiente",
                    subtitle = "Aún no se ha leído la tabla de vecinos de ningún nodo.",
                ) {
                    Text(
                        "Se actualizará al conectar con cada nodo. También puedes usar " +
                            "Acciones › Preguntar vecinos desde su ficha.",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        if (conPos.size >= 2) {
            item {
                CollapsibleCard(
                    title = "Separación entre nodos",
                    subtitle = "Distancia en línea recta. El enlace real depende " +
                        "además del terreno.",
                ) {
                    // Sólo los pares más separados: con seis nodos son quince
                    // pares y la lista completa no se lee.
                    parejasMasLejanas(conPos, 4).forEach { (a, b, m) ->
                        DataRow(
                            label = "${a.title} ↔ ${b.title}",
                            value = if (m >= 1000) "%.1f km".format(m / 1000) else "${m.roundToInt()} m",
                            mono = true,
                        )
                    }
                }
            }
        }

        if (sinPos.isNotEmpty()) {
            item {
                SectionCard(
                    title = "Sin posición",
                    subtitle = "Estos no se pueden dibujar, y la central no puede " +
                        "situar lo que vean.",
                    severity = Severity.WARN,
                ) {
                    sinPos.forEach { n ->
                        DataRow(
                            label = n.title,
                            value = n.roleEnum.label,
                            severity = Severity.WARN,
                            supporting = if (n.nodeId in idsSoloPlataforma) {
                                "Sin emparejar en este móvil: emparéjalo junto al nodo " +
                                    "y fija su posición en Ubicación."
                            } else {
                                null
                            },
                        )
                    }
                    Spacer(Modifier.height(Sp.xs))
                    Text(
                        "Un nodo sin coordenadas detecta el fuego igual, pero la " +
                            "central necesita el vértice para proyectar el rumbo: sin " +
                            "él, la detección no se convierte en un punto del mapa.",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

@Composable
private fun RealNodeMap(
    nodes: List<SavedNode>,
    links: List<MeshLink>,
    contacts: Map<Int, NodeContact>,
    selected: Int?,
    onSelect: (Int) -> Unit,
    onSelectLink: (MeshLink) -> Unit,
    onTapEmpty: () -> Unit,
) {
    if (LocalInspectionMode.current) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(430.dp)
                .clip(MaterialTheme.shapes.small),
        ) {
            Croquis(
                nodos = nodes,
                selected = selected,
                onSelect = onSelect,
                onCandidatos = { ids -> ids.firstOrNull()?.let(onSelect) },
                onTapVacio = onTapEmpty,
            )
            Surface(
                shape = MaterialTheme.shapes.small,
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                modifier = Modifier.align(Alignment.TopEnd).padding(Sp.s),
            ) {
                Text(
                    "Vista previa · sin teselas",
                    style = MaterialTheme.typography.labelLarge,
                    modifier = Modifier.padding(horizontal = Sp.m, vertical = Sp.s),
                )
            }
        }
        return
    }

    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val density = LocalDensity.current
    val currentColor = MaterialTheme.status.content(Severity.OK)
    val delayedColor = MaterialTheme.status.content(Severity.WARN)
    val downColor = MaterialTheme.status.content(Severity.DANGER)
    val unknownColor = MaterialTheme.colorScheme.outline
    val markerStroke = MaterialTheme.colorScheme.surface
    val selectedStroke = MaterialTheme.colorScheme.secondaryContainer
    val twoWayColor = MaterialTheme.colorScheme.primary
    val oneWayColor = MaterialTheme.colorScheme.secondary
    val staleColor = MaterialTheme.colorScheme.outline
    val markerSize = with(density) { 32.dp.roundToPx() }
    val selectedSize = with(density) { 40.dp.roundToPx() }
    val strokeWidth = with(density) { 2.dp.roundToPx() }
    val selectedStrokeWidth = with(density) { 4.dp.roundToPx() }
    val nodeKey = nodes.joinToString("|") { "${it.nodeId}:${it.lat}:${it.lon}" }
    var fittedNodeKey by remember { mutableStateOf<String?>(null) }
    var interactionEnabled by remember { mutableStateOf(false) }

    val mapView = remember(context) {
        Configuration.getInstance().userAgentValue = context.packageName
        MapView(context).apply {
            setTileSource(TileSourceFactory.MAPNIK)
            setMultiTouchControls(true)
            isTilesScaledToDpi = true
            minZoomLevel = 3.0
            maxZoomLevel = 20.0
            zoomController.setVisibility(
                CustomZoomButtonsController.Visibility.NEVER,
            )
            controller.setZoom(6.0)
            controller.setCenter(GeoPoint(40.4168, -3.7038))
        }
    }

    DisposableEffect(lifecycleOwner, mapView) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> mapView.onResume()
                Lifecycle.Event.ON_PAUSE -> mapView.onPause()
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            mapView.onResume()
        }
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            mapView.onPause()
            mapView.onDetach()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(430.dp)
            .clip(MaterialTheme.shapes.small),
    ) {
        AndroidView(
            factory = { mapView },
            modifier = Modifier.fillMaxWidth().height(430.dp),
            update = { map ->
                // Un mapa dentro de una LazyColumn no puede apropiarse de los
                // gestos verticales por defecto: la pantalla quedaría atrapada
                // al intentar hacer scroll sobre él. Sólo recibe gestos cuando
                // el usuario activa de forma explícita el modo de exploración.
                map.isEnabled = interactionEnabled
                map.setMultiTouchControls(interactionEnabled)
                map.zoomController.setVisibility(
                    CustomZoomButtonsController.Visibility.NEVER,
                )
                if (interactionEnabled) {
                    map.setOnTouchListener { view, event ->
                        when (event.actionMasked) {
                            MotionEvent.ACTION_DOWN,
                            MotionEvent.ACTION_POINTER_DOWN,
                            MotionEvent.ACTION_MOVE,
                            -> view.parent?.requestDisallowInterceptTouchEvent(true)
                            MotionEvent.ACTION_UP,
                            MotionEvent.ACTION_CANCEL,
                            -> view.parent?.requestDisallowInterceptTouchEvent(false)
                        }
                        false
                    }
                } else {
                    map.setOnTouchListener(null)
                    map.parent?.requestDisallowInterceptTouchEvent(false)
                }
            map.overlays.clear()
            map.overlays.add(
                MapEventsOverlay(
                    object : MapEventsReceiver {
                        override fun singleTapConfirmedHelper(point: GeoPoint?): Boolean {
                            onTapEmpty()
                            return false
                        }

                        override fun longPressHelper(point: GeoPoint?): Boolean = false
                    },
                ),
            )
            map.overlays.add(CopyrightOverlay(context))

            // Los enlaces se añaden antes que los marcadores para que los
            // nodos siempre queden por encima y sigan siendo fáciles de tocar.
            links.forEach { link ->
                val color = when {
                    !link.active -> staleColor
                    link.bidirectional -> twoWayColor
                    else -> oneWayColor
                }
                Polyline(map).apply {
                    setPoints(
                        listOf(
                            GeoPoint(link.a.lat, link.a.lon),
                            GeoPoint(link.b.lat, link.b.lon),
                        ),
                    )
                    outlinePaint.color = color
                        .copy(alpha = if (link.active) 0.88f else 0.52f)
                        .toArgb()
                    outlinePaint.strokeWidth = with(density) {
                        (if (link.bidirectional) 4.dp else 3.dp).toPx()
                    }
                    outlinePaint.strokeCap = Paint.Cap.ROUND
                    if (!link.bidirectional) {
                        outlinePaint.pathEffect = DashPathEffect(
                            floatArrayOf(
                                with(density) { 12.dp.toPx() },
                                with(density) { 8.dp.toPx() },
                            ),
                            0f,
                        )
                    }
                    setOnClickListener { _, _, _ ->
                        onSelectLink(link)
                        true
                    }
                    map.overlays.add(this)
                }
            }

            nodes.forEach { node ->
                val statusColor = when (contacts[node.nodeId]?.state?.severity) {
                    Severity.OK -> currentColor
                    Severity.WARN -> delayedColor
                    Severity.DANGER -> downColor
                    Severity.NEUTRAL, null -> unknownColor
                }
                val isSelected = node.nodeId == selected
                val iconSize = if (isSelected) selectedSize else markerSize
                val icon = RoleMapDrawable(
                    role = node.roleEnum,
                    fillColor = statusColor.toArgb(),
                    strokeColor = if (isSelected) {
                        selectedStroke.toArgb()
                    } else {
                        markerStroke.toArgb()
                    },
                    strokeWidthPx = (if (isSelected) selectedStrokeWidth else strokeWidth).toFloat(),
                    sizePx = iconSize,
                )
                Marker(map).apply {
                    position = GeoPoint(node.lat, node.lon)
                    setAnchor(Marker.ANCHOR_CENTER, Marker.ANCHOR_CENTER)
                    setIcon(icon)
                    setOnMarkerClickListener { marker, mapView ->
                        onSelect(node.nodeId)
                        mapView.controller.animateTo(marker.position)
                        true
                    }
                    map.overlays.add(this)
                }
            }

            if (nodes.isNotEmpty() && fittedNodeKey != nodeKey) {
                fittedNodeKey = nodeKey
                map.post {
                    if (nodes.size == 1) {
                        map.controller.setZoom(17.0)
                        map.controller.animateTo(GeoPoint(nodes.first().lat, nodes.first().lon))
                    } else {
                        val bounds = BoundingBox.fromGeoPoints(
                            nodes.map { GeoPoint(it.lat, it.lon) },
                        )
                        map.zoomToBoundingBox(bounds, true, 96)
                    }
                }
            }
            map.invalidate()
            },
        )

        Surface(
            onClick = { interactionEnabled = !interactionEnabled },
            shape = MaterialTheme.shapes.small,
            color = if (interactionEnabled) {
                MaterialTheme.colorScheme.secondaryContainer
            } else {
                MaterialTheme.colorScheme.surfaceContainerHigh
            },
            contentColor = if (interactionEnabled) {
                MaterialTheme.colorScheme.onSecondaryContainer
            } else {
                MaterialTheme.colorScheme.onSurface
            },
            tonalElevation = 6.dp,
            shadowElevation = 3.dp,
            modifier = Modifier.align(Alignment.TopEnd).padding(Sp.s),
        ) {
            Text(
                if (interactionEnabled) "Cerrar mapa" else "Explorar mapa",
                style = MaterialTheme.typography.labelLarge,
                modifier = Modifier.padding(horizontal = Sp.m, vertical = Sp.s),
            )
        }
    }
}

/**
 * Símbolo nativo para osmdroid con el mismo vocabulario que [RoleMarker].
 * Compose no puede dibujarse directamente dentro de un Marker, por eso esta
 * pequeña Drawable replica las tres geometrías sin recurrir a bitmaps.
 */
private class RoleMapDrawable(
    private val role: Role,
    fillColor: Int,
    strokeColor: Int,
    strokeWidthPx: Float,
    private val sizePx: Int,
) : Drawable() {
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
        color = fillColor
    }
    private val stroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        color = strokeColor
        strokeWidth = strokeWidthPx
        strokeJoin = Paint.Join.ROUND
        strokeCap = Paint.Cap.ROUND
    }

    override fun getIntrinsicWidth(): Int = sizePx
    override fun getIntrinsicHeight(): Int = sizePx

    override fun draw(canvas: android.graphics.Canvas) {
        val width = bounds.width().takeIf { it > 0 }?.toFloat() ?: sizePx.toFloat()
        val height = bounds.height().takeIf { it > 0 }?.toFloat() ?: sizePx.toFloat()
        val left = bounds.left.toFloat()
        val top = bounds.top.toFloat()
        val cx = left + width / 2f
        val cy = top + height / 2f
        val half = minOf(width, height) / 2f
        val inset = stroke.strokeWidth / 2f + half * 0.08f
        val radius = (half - inset).coerceAtLeast(1f)

        when (role) {
            Role.CAMERA, Role.UNSET -> {
                canvas.drawCircle(cx, cy, radius, fill)
                canvas.drawCircle(cx, cy, radius, stroke)
            }
            Role.REPEATER -> {
                val triangle = Path().apply {
                    moveTo(cx, cy - radius)
                    lineTo(cx + radius, cy + radius * 0.80f)
                    lineTo(cx - radius, cy + radius * 0.80f)
                    close()
                }
                canvas.drawPath(triangle, fill)
                canvas.drawPath(triangle, stroke)
            }
            Role.ROUTER -> {
                val sideHalf = radius * 0.82f
                canvas.drawRect(
                    cx - sideHalf,
                    cy - sideHalf,
                    cx + sideHalf,
                    cy + sideHalf,
                    fill,
                )
                canvas.drawRect(
                    cx - sideHalf,
                    cy - sideHalf,
                    cx + sideHalf,
                    cy + sideHalf,
                    stroke,
                )
            }
        }
    }

    override fun setAlpha(alpha: Int) {
        fill.alpha = alpha
        stroke.alpha = alpha
        invalidateSelf()
    }

    override fun setColorFilter(colorFilter: ColorFilter?) {
        fill.colorFilter = colorFilter
        stroke.colorFilter = colorFilter
        invalidateSelf()
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}

/** Una recepción tiene dirección: [from] emitió y [to] fue quien la oyó. */
private data class RadioReception(
    val from: Int,
    val to: Int,
    val rssiDbm: Int?,
    val observedAt: Long,
    val active: Boolean,
)

/** Enlace deduplicado para que un par de nodos se dibuje una sola vez. */
private data class MeshLink(
    val a: SavedNode,
    val b: SavedNode,
    val aToB: RadioReception?,
    val bToA: RadioReception?,
    val observedAt: Long,
    val active: Boolean,
) {
    val bidirectional: Boolean get() = aToB != null && bToA != null

    val title: String
        get() = if (bidirectional) {
            "${a.title} ↔ ${b.title}"
        } else {
            val direction = aToB ?: bToA
            val from = if (direction?.from == a.nodeId) a else b
            val to = if (direction?.to == a.nodeId) a else b
            "${from.title} → ${to.title}"
        }

}

@Composable
private fun FichaDelEnlace(link: MeshLink) {
    SectionCard(
        title = link.title,
        subtitle = "Detalle del enlace de radio seleccionado en el mapa.",
        severity = if (link.active) Severity.NEUTRAL else Severity.WARN,
    ) {
        DataRow(
            label = "Estado",
            value = if (link.active) "Activo" else "Observación antigua",
            severity = if (link.active) Severity.OK else Severity.WARN,
        )
        DataRow(
            label = "Cobertura",
            value = if (link.bidirectional) "Ambos se oyen" else "Un solo sentido",
            severity = if (link.bidirectional) Severity.OK else Severity.WARN,
        )
        link.aToB?.let { direction ->
            DataRow(
                label = "${link.a.title} → ${link.b.title}",
                value = direction.rssiDbm?.let { "$it dBm" } ?: "RSSI desconocido",
                supporting = "${link.b.title} escucha a ${link.a.title}",
                mono = direction.rssiDbm != null,
            )
        }
        link.bToA?.let { direction ->
            DataRow(
                label = "${link.b.title} → ${link.a.title}",
                value = direction.rssiDbm?.let { "$it dBm" } ?: "RSSI desconocido",
                supporting = "${link.a.title} escucha a ${link.b.title}",
                mono = direction.rssiDbm != null,
            )
        }
        DataRow("Última observación", edadEnlace(link.observedAt))
    }
}

/**
 * Convierte las tablas locales de vecinos en una topología dirigida.
 *
 * Si A guarda a B como vecino, A ha oído a B: la recepción es B → A. Cuando
 * `theyHearMe` está confirmado también existe A → B. Las lecturas de ambos
 * extremos se combinan, pero una observación caducada nunca convierte en
 * bidireccional un enlace que actualmente sólo consta en un sentido.
 */
private fun enlacesDeRadio(nodes: List<SavedNode>): List<MeshLink> {
    val now = System.currentTimeMillis()
    val byId = nodes.associateBy { it.nodeId }
    val receptions = mutableListOf<RadioReception>()

    nodes.forEach { source ->
        source.neighbors.forEach { neighbor ->
            if (neighbor.nodeId == source.nodeId || byId[neighbor.nodeId] == null) return@forEach
            val active = neighbor.aliveAtRead && neighbor.observedAt > 0 &&
                now - neighbor.observedAt <= NEIGHBOR_TTL_MS
            // El propietario de la tabla (source) oye al vecino.
            receptions += RadioReception(
                from = neighbor.nodeId,
                to = source.nodeId,
                rssiDbm = neighbor.rssiDbm.takeUnless { it == 0 },
                observedAt = neighbor.observedAt,
                active = active,
            )
            // El vecino confirmó por HELLO que también oye a source.
            if (neighbor.hearsMe) {
                receptions += RadioReception(
                    from = source.nodeId,
                    to = neighbor.nodeId,
                    rssiDbm = neighbor.reverseDbm.takeUnless { it == 0 },
                    observedAt = neighbor.observedAt,
                    active = active,
                )
            }
        }
    }

    return receptions
        .groupBy { minOf(it.from, it.to) to maxOf(it.from, it.to) }
        .mapNotNull { (pair, all) ->
            val a = byId[pair.first]?.takeIf { it.hasPosition } ?: return@mapNotNull null
            val b = byId[pair.second]?.takeIf { it.hasPosition } ?: return@mapNotNull null
            val fresh = all.filter { it.active }
            val basis = if (fresh.isNotEmpty()) fresh else all
            val directions = basis
                .groupBy { it.from to it.to }
                .mapValues { (_, values) -> values.maxBy { it.observedAt } }
            MeshLink(
                a = a,
                b = b,
                aToB = directions[a.nodeId to b.nodeId],
                bToA = directions[b.nodeId to a.nodeId],
                observedAt = basis.maxOf { it.observedAt },
                active = fresh.isNotEmpty(),
            )
        }
        .sortedWith(compareBy<MeshLink> { it.a.nodeId }.thenBy { it.b.nodeId })
}

@Composable
private fun EnlacesDelNodo(node: SavedNode, allNodes: List<SavedNode>) {
    val byId = remember(allNodes) { allNodes.associateBy { it.nodeId } }
    SectionCard(
        title = "Enlaces de ${node.title}",
        subtitle = "Quién oye a quién según la última tabla de radio leída.",
    ) {
        if (node.neighbors.isEmpty()) {
            Text(
                "Sin datos todavía. Se leerán al volver a conectar con este nodo.",
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            node.neighbors.sortedBy { it.nodeId }.forEach { neighbor ->
                val target = byId[neighbor.nodeId]
                val targetName = target?.title ?: "Nodo ${neighbor.nodeId}"
                val active = neighbor.aliveAtRead && neighbor.observedAt > 0 &&
                    System.currentTimeMillis() - neighbor.observedAt <= NEIGHBOR_TTL_MS
                val supporting = buildString {
                    append("${node.title} recibe a ${neighbor.rssiDbm} dBm")
                    if (neighbor.hearsMe && neighbor.reverseDbm != 0) {
                        append(" · $targetName recibe a ${neighbor.reverseDbm} dBm")
                    }
                    append(" · ${edadEnlace(neighbor.observedAt)}")
                }
                DataRow(
                    label = targetName,
                    value = when {
                        !active -> "Dato antiguo"
                        neighbor.hearsMe -> "Ambos se oyen"
                        else -> "Sólo ${node.title} oye"
                    },
                    supporting = supporting,
                    severity = when {
                        !active -> Severity.NEUTRAL
                        neighbor.hearsMe -> Severity.OK
                        else -> Severity.WARN
                    },
                )
            }
        }
    }
}

/**
 * La ficha del nodo tocado, COMO TARJETA en la lista y no como hoja modal:
 * una hoja tapa el croquis (no se ve el punto mientras se lee su coordenada)
 * y medio gesto con guante la cierra. Una coordenada GPS no se guarda detrás
 * de un gesto.
 *
 * Tarjeta a mano y no SectionCard por una sola razón: el nombre del nodo va
 * en titleLarge, fuera del lienzo, y el título de SectionCard es titleMedium.
 * Los tokens son los mismos que los de SectionCard.
 */
@Composable
private fun FichaDelTocado(
    n: SavedNode,
    contact: NodeContact?,
    actions: MapScreenActions,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
            contentColor = MaterialTheme.colorScheme.onSurface,
        ),
        elevation = CardDefaults.cardElevation(0.dp, 0.dp, 0.dp, 0.dp, 0.dp, 0.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shape = MaterialTheme.shapes.medium,
    ) {
        Column(Modifier.padding(Sp.cardPadding)) {
            Text(
                n.title,
                style = MaterialTheme.typography.titleLarge,
                color = MaterialTheme.colorScheme.onSurface,
            )
            Text(
                "Última posición leída de este nodo.",
                style = MaterialTheme.typography.bodyLarge,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = Sp.hair),
            )
            Spacer(Modifier.height(Sp.xs))
            val contactState = contact?.state ?: NodeContactState.UNKNOWN
            DataRow(
                label = "Comunicación",
                value = contactState.label,
                severity = contactState.severity,
                supporting = when {
                    contact != null && contact.lastSeenAt > 0L ->
                        "Última llamada correcta ${edadEnlace(contact.lastSeenAt)}"
                    contactState == NodeContactState.UNKNOWN ->
                        "El modo invitado no vigila continuamente este nodo"
                    else -> null
                },
            )
            DataRow("Rol", n.roleEnum.label)
            DataRow("Latitud", "%.6f".format(n.lat), mono = true)
            DataRow("Longitud", "%.6f".format(n.lon), mono = true)
            if (n.towerM > 0) {
                DataRow("Altura del mástil", "%.1f m".format(n.towerM))
            }
            DataRow("Leída", antiguedad(n.positionAt))
            // La antigüedad no es un adorno: si el poste se movió y
            // nadie releyó el nodo, esta pantalla miente con
            // aspecto de verdad.
            if (esVieja(n.positionAt)) {
                StatusChip("Posición antigua", severity = Severity.WARN)
                Spacer(Modifier.height(Sp.hair))
                Text(
                    "Hace más de tres meses. Si el poste se ha movido, " +
                        "esto ya no es donde está.",
                    style = MaterialTheme.typography.bodyLarge,
                )
            }
            Spacer(Modifier.height(Sp.xs))
            val addr = n.bleAddress
            val host = n.host
            // "Ver la ficha" CONECTA (BLE si hay MAC; si no, WiFi). La
            // navegación a la ficha es automática: MainActivity observa
            // state.sessionId en un LaunchedEffect y abre Detail.NODE en
            // cuanto la sesión existe — aquí no hay que navegar a mano.
            ActionButton(
                "Ver la ficha",
                emphasis = ActionEmphasis.PRIMARY,
                enabled = addr != null || host != null,
            ) {
                if (addr != null) {
                    actions.connectBle(n.nodeId, addr, n.title)
                } else {
                    host?.let { actions.connectHttp(n.nodeId, it) }
                }
            }
            Spacer(Modifier.height(Sp.xs))
            Row(horizontalArrangement = Arrangement.spacedBy(Sp.xs)) {
                ActionButton(
                    if (addr != null) "Bluetooth" else "Sin MAC aún",
                    enabled = addr != null,
                    modifier = Modifier.weight(1f),
                ) {
                    if (addr != null) actions.connectBle(n.nodeId, addr, n.title)
                }
                ActionButton(
                    if (host != null) "WiFi" else "Sin IP aún",
                    enabled = host != null,
                    modifier = Modifier.weight(1f),
                ) { host?.let { actions.connectHttp(n.nodeId, it) } }
            }
        }
    }
}

/**
 * El dibujo.
 *
 * Proyección plana local: a la escala de una red de vigilancia —kilómetros, no
 * cientos— la curvatura de la Tierra no se nota, así que basta con corregir la
 * longitud por el coseno de la latitud. Sin esa corrección, en España un grado
 * de longitud mide unos 79 km frente a los 111 de uno de latitud, y el croquis
 * saldría estirado un 40 % en horizontal: dos nodos alineados en un valle
 * parecerían estar en diagonal.
 */
@Composable
private fun Croquis(
    nodos: List<SavedNode>,
    selected: Int?,
    onSelect: (Int) -> Unit,
    onCandidatos: (List<Int>) -> Unit,
    onTapVacio: () -> Unit,
) {
    // Los colores se capturan AQUÍ, antes del Canvas: dentro de un DrawScope
    // no hay composición y MaterialTheme no se puede leer.
    val fondo = MaterialTheme.colorScheme.surfaceContainerLow
    val bordeLienzo = MaterialTheme.colorScheme.outlineVariant
    val rejilla = MaterialTheme.colorScheme.outline
    val anilloFondo = MaterialTheme.colorScheme.surface
    val anilloSeleccion = MaterialTheme.colorScheme.primary
    // El croquis antiguo conserva un único color estructural por rol. Los
    // colores semánticos quedan reservados a disponibilidad y avisos.
    val colorCamara = MaterialTheme.colorScheme.primary
    val colorRepetidor = MaterialTheme.colorScheme.primary
    val colorRouter = MaterialTheme.colorScheme.primary
    val colorSinRol = MaterialTheme.colorScheme.outline
    val colorViejo = MaterialTheme.status.content(Severity.WARN)

    val latMedia = nodos.map { it.lat }.average()
    val kx = cos(latMedia * PI / 180.0)

    // Extremos en grados, corregidos, con un margen para que ningún punto
    // quede pegado al borde.
    val xs = nodos.map { it.lon * kx }
    val ys = nodos.map { it.lat }
    val anchoG = max(xs.max() - xs.min(), 1e-9)
    val altoG = max(ys.max() - ys.min(), 1e-9)
    // Un solo nodo, o varios en el mismo punto: se fuerza una ventana mínima
    // de unos 200 m para que no se dibuje un punto en el centro con una escala
    // absurda de "0 m".
    val span = max(max(anchoG, altoG), 0.002)

    var puntos by remember { mutableStateOf<List<Triple<Int, Offset, String>>>(emptyList()) }

    // BoxWithConstraints y no Box: hace falta el ancho en pixeles para que las
    // etiquetas no se salgan. Sin acotarlas, la de un nodo pegado al borde
    // derecho se corta a media palabra, y "Router Fogars" se lee "Router Fogar".
    BoxWithConstraints(
        Modifier
            .fillMaxWidth()
            .aspectRatio(1f)
            .background(fondo)
            .border(1.dp, bordeLienzo)
            .pointerInput(puntos) {
                detectTapGestures { tap ->
                    // Radio generoso: esto se usa con guantes. En dp y no en
                    // píxeles crudos: los 90 px de antes eran ~30 dp en un
                    // móvil de densidad 3 y menos aún en uno de densidad 4.
                    val radio = 32.dp.toPx()
                    val cerca = puntos.filter { (_, p, _) ->
                        (p - tap).getDistance() < radio
                    }
                    when {
                        cerca.isEmpty() -> onTapVacio()
                        cerca.size == 1 -> onSelect(cerca.single().first)
                        // Dos o más al alcance del dedo: elegir "el más
                        // cercano" en silencio abre la ficha equivocada sin
                        // que nadie lo note. Se pregunta.
                        else -> onCandidatos(cerca.map { it.first })
                    }
                }
            }
    ) {
        Canvas(Modifier.fillMaxWidth().aspectRatio(1f)) {
            val pad = size.minDimension * 0.12f
            val util = size.minDimension - pad * 2
            val cx = (xs.max() + xs.min()) / 2
            val cy = (ys.max() + ys.min()) / 2

            fun proyecta(n: SavedNode): Offset {
                val dx = ((n.lon * kx) - cx) / span
                val dy = (n.lat - cy) / span
                // El norte va arriba: se invierte la Y, porque en pantalla
                // crece hacia abajo. Sin esto el croquis sale reflejado y todo
                // el que lo mire con una brújula en la mano se pierde.
                return Offset(
                    x = pad + util / 2 + (dx * util).toFloat(),
                    y = pad + util / 2 - (dy * util).toFloat(),
                )
            }

            // Rejilla
            val paso = util / 4
            for (i in 0..4) {
                drawLine(
                    rejilla.copy(alpha = 0.25f),
                    Offset(pad + i * paso, pad), Offset(pad + i * paso, pad + util),
                    strokeWidth = 1.dp.toPx(),
                )
                drawLine(
                    rejilla.copy(alpha = 0.25f),
                    Offset(pad, pad + i * paso), Offset(pad + util, pad + i * paso),
                    strokeWidth = 1.dp.toPx(),
                )
            }

            val calc = nodos.map { n -> Triple(n.nodeId, proyecta(n), n.title) }
            puntos = calc

            // Enlaces posibles: sólo entre pares a menos de 8 km, que es el
            // orden de lo que aguanta este enlace en terreno abierto. No es una
            // topología real —la malla la deciden los nodos—, es una pista de
            // qué pares están a tiro.
            for (i in nodos.indices) {
                for (j in i + 1 until nodos.size) {
                    val m = metros(nodos[i], nodos[j])
                    if (m < 8000) {
                        drawLine(
                            rejilla.copy(alpha = 0.5f),
                            calc[i].second, calc[j].second,
                            strokeWidth = 1.5.dp.toPx(),
                        )
                    }
                }
            }

            nodos.forEachIndexed { i, n ->
                val p = calc[i].second
                val c = when (n.roleEnum) {
                    Role.CAMERA -> colorCamara
                    Role.REPEATER -> colorRepetidor
                    Role.ROUTER -> colorRouter
                    Role.UNSET -> colorSinRol
                }
                val r = if (n.nodeId == selected) 14.dp.toPx() else 10.dp.toPx()
                drawCircle(c, r, p)
                // Anillo en surface, como el de RoleMarker: separa el punto de
                // la rejilla y de los enlaces que pasan por debajo.
                drawCircle(anilloFondo, r, p, style = Stroke(width = 1.5.dp.toPx()))
                var rAnillo = r + 4.dp.toPx()
                if (n.nodeId == selected) {
                    // Selección con tres canales: radio mayor, este anillo, y
                    // la píldora de la etiqueta en secondaryContainer.
                    drawCircle(anilloSeleccion, rAnillo, p, style = Stroke(width = 2.dp.toPx()))
                    rAnillo += 5.dp.toPx()
                }
                if (esVieja(n.positionAt)) {
                    // Posición de hace más de tres meses: se ve EN el dibujo,
                    // no solo en la ficha — un croquis viejo con aspecto de
                    // recién leído miente.
                    drawCircle(
                        colorViejo,
                        rAnillo,
                        p,
                        style = Stroke(
                            width = 2.dp.toPx(),
                            pathEffect = PathEffect.dashPathEffect(
                                floatArrayOf(6.dp.toPx(), 4.dp.toPx()),
                            ),
                        ),
                    )
                }
            }
        }

        // Las etiquetas van en Text de Compose y no en el Canvas: dibujar
        // texto en un Canvas exige bajar al Paint de Android y pierde el
        // escalado de fuente del sistema, que es justo lo que necesita alguien
        // que no ve bien de cerca.
        val textMeasurer = rememberTextMeasurer()
        val estiloEtiqueta = MaterialTheme.typography.labelLarge
        val anchoPx = with(LocalDensity.current) { maxWidth.toPx() }
        puntos.forEach { (id, p, titulo) ->
            // Medida REAL del texto, no una estimación por caracteres: la X se
            // acota a los bordes con el ancho de verdad de la píldora. Medir
            // aquí es barato — son un puñado de nodos.
            val anchoTexto = textMeasurer
                .measure(AnnotatedString(titulo), estiloEtiqueta)
                .size.width
            Surface(
                shape = MaterialTheme.shapes.extraSmall,
                // Píldora SÓLIDA, sin alfa: la etiqueta tiene que existir
                // encima de la rejilla y de los enlaces. La del seleccionado
                // va en secondaryContainer, y eso es lo que la distingue.
                color = if (id == selected) {
                    MaterialTheme.colorScheme.secondaryContainer
                } else {
                    MaterialTheme.colorScheme.surfaceContainerLowest
                },
                contentColor = if (id == selected) {
                    MaterialTheme.colorScheme.onSecondaryContainer
                } else {
                    MaterialTheme.colorScheme.onSurface
                },
                // offset con lambda: se mide en pixeles y se resuelve en la
                // fase de layout, que es cuando ya se conocen las posiciones
                // que acaba de calcular el Canvas.
                modifier = Modifier.offset {
                    val ancho = anchoTexto + Sp.xs.toPx() * 2
                    val x = (p.x - ancho / 2f)
                        .coerceIn(2.dp.toPx(), (anchoPx - ancho).coerceAtLeast(2.dp.toPx()))
                    IntOffset(x.roundToInt(), (p.y + 18.dp.toPx()).roundToInt())
                },
            ) {
                Text(
                    titulo,
                    style = estiloEtiqueta,
                    maxLines = 1,
                    modifier = Modifier.padding(horizontal = Sp.xs, vertical = Sp.hair),
                )
            }
        }

        // La escala: sin ella el croquis no dice si son 200 m o 20 km. Sobre
        // la misma píldora sólida que las etiquetas, y por el mismo motivo.
        Surface(
            shape = MaterialTheme.shapes.extraSmall,
            color = MaterialTheme.colorScheme.surfaceContainerLowest,
            contentColor = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.padding(Sp.xs),
        ) {
            Text(
                escala(span),
                style = MaterialTheme.typography.labelLarge,
                modifier = Modifier.padding(horizontal = Sp.xs, vertical = Sp.hair),
            )
        }
    }
}

/**
 * La forma cuenta el rol y el color cuenta la disponibilidad. Son dos canales
 * separados: nunca se usa verde/amarillo/rojo para distinguir equipos.
 */
@Composable
private fun Leyenda(links: List<MeshLink>, contacts: List<NodeContactState>) {
    // Dos filas de dos: cuatro entradas en una sola fila no caben a
    // fontScale 1.3, y una leyenda con scroll horizontal no es una leyenda.
    Column(
        Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(Sp.hair),
    ) {
        Row(Modifier.fillMaxWidth()) {
            LeyendaRol(Role.CAMERA, Modifier.weight(1f))
            LeyendaRol(Role.REPEATER, Modifier.weight(1f))
        }
        Row(Modifier.fillMaxWidth()) {
            LeyendaRol(Role.ROUTER, Modifier.weight(1f))
            LeyendaViejo(Modifier.weight(1f))
        }
        Spacer(Modifier.height(Sp.hair))
        Text(
            "Estado",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(Modifier.fillMaxWidth()) {
            LeyendaEstado(
                state = NodeContactState.CURRENT,
                count = contacts.count { it == NodeContactState.CURRENT },
                modifier = Modifier.weight(1f),
            )
            LeyendaEstado(
                state = NodeContactState.DELAYED,
                count = contacts.count { it == NodeContactState.DELAYED },
                modifier = Modifier.weight(1f),
            )
        }
        Row(Modifier.fillMaxWidth()) {
            LeyendaEstado(
                state = NodeContactState.WARNING,
                count = contacts.count { it == NodeContactState.WARNING },
                modifier = Modifier.weight(1f),
            )
            LeyendaEstado(
                state = NodeContactState.ALARM,
                count = contacts.count { it == NodeContactState.ALARM },
                modifier = Modifier.weight(1f),
            )
        }
        Row(Modifier.fillMaxWidth()) {
            LeyendaEstado(
                state = NodeContactState.DOWN,
                count = contacts.count { it == NodeContactState.DOWN },
                modifier = Modifier.weight(1f),
            )
            LeyendaEstado(
                state = NodeContactState.UNKNOWN,
                count = contacts.count { it == NodeContactState.UNKNOWN },
                modifier = Modifier.weight(1f),
            )
        }
        Spacer(Modifier.height(Sp.hair))
        Text(
            "Radio · ${links.count { it.active }} activos" +
                if (links.any { !it.active }) " · ${links.count { !it.active }} antiguos" else "",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(Modifier.fillMaxWidth()) {
            LeyendaEnlace(
                label = "ambos se oyen",
                color = MaterialTheme.colorScheme.primary,
                dashed = false,
                modifier = Modifier.weight(1f),
            )
            LeyendaEnlace(
                label = "un solo sentido",
                color = MaterialTheme.colorScheme.secondary,
                dashed = true,
                modifier = Modifier.weight(1f),
            )
        }
        LeyendaEnlace(
            label = "observación antigua",
            color = MaterialTheme.colorScheme.outline,
            dashed = false,
        )
    }
}

@Composable
private fun LeyendaEstado(
    state: NodeContactState,
    count: Int,
    modifier: Modifier = Modifier,
) {
    val color = if (state == NodeContactState.UNKNOWN) {
        MaterialTheme.colorScheme.outline
    } else {
        MaterialTheme.status.content(state.severity)
    }
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Canvas(Modifier.size(20.dp)) {
            drawCircle(color, radius = size.minDimension / 2f - 3.dp.toPx())
        }
        Spacer(Modifier.width(Sp.xs))
        Text(
            "${state.label} ($count)",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun LeyendaEnlace(
    label: String,
    color: androidx.compose.ui.graphics.Color,
    dashed: Boolean,
    modifier: Modifier = Modifier,
) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Canvas(Modifier.width(36.dp).height(20.dp)) {
            drawLine(
                color = color,
                start = Offset(0f, size.height / 2f),
                end = Offset(size.width, size.height / 2f),
                strokeWidth = 3.dp.toPx(),
                pathEffect = if (dashed) {
                    PathEffect.dashPathEffect(floatArrayOf(8.dp.toPx(), 5.dp.toPx()))
                } else {
                    null
                },
            )
        }
        Spacer(Modifier.width(Sp.xs))
        Text(
            label,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun LeyendaRol(rol: Role, modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        RoleMarker(mark = rol.mark(), size = 28.dp)
        Spacer(Modifier.width(Sp.xs))
        Text(
            rol.label,
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** La entrada de la leyenda para el anillo discontinuo de posición antigua. */
@Composable
private fun LeyendaViejo(modifier: Modifier = Modifier) {
    val colorViejo = MaterialTheme.status.content(Severity.WARN)
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Canvas(Modifier.size(28.dp)) {
            drawCircle(
                colorViejo,
                radius = size.minDimension / 2f - 3.dp.toPx(),
                style = Stroke(
                    width = 2.dp.toPx(),
                    pathEffect = PathEffect.dashPathEffect(
                        floatArrayOf(6.dp.toPx(), 4.dp.toPx()),
                    ),
                ),
            )
        }
        Spacer(Modifier.width(Sp.xs))
        Text(
            "posición antigua",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/**
 * Distancia en metros por la fórmula plana local.
 *
 * PRECISIÓN REAL frente a la haversine: ~0,1 % de error, que son unos 11 m a
 * 10 km y 31 m a 30 km. El error viene de
 * usar una constante de 111 320 m por grado de latitud, cuando el arco de
 * meridiano varía entre 110 570 y 111 690 m según la latitud.
 *
 * Es suficiente PARA LO QUE SE USA: decidir si dos nodos están a tiro de radio
 * y enseñar una separación aproximada. No sirve para navegar ni para
 * replantear, y de ahí el aviso: si algún día hace falta precisión métrica,
 * hay que cambiar a la haversine o a Vincenty, no confiar en esto.
 */
private fun metros(a: SavedNode, b: SavedNode): Double {
    val mPorGradoLat = 111_320.0
    val dLat = (a.lat - b.lat) * mPorGradoLat
    val dLon = (a.lon - b.lon) * mPorGradoLat * cos((a.lat + b.lat) / 2 * PI / 180.0)
    return kotlin.math.sqrt(dLat * dLat + dLon * dLon)
}

private fun parejasMasLejanas(
    nodos: List<SavedNode>,
    cuantas: Int,
): List<Triple<SavedNode, SavedNode, Double>> {
    val out = mutableListOf<Triple<SavedNode, SavedNode, Double>>()
    for (i in nodos.indices) {
        for (j in i + 1 until nodos.size) {
            out += Triple(nodos[i], nodos[j], metros(nodos[i], nodos[j]))
        }
    }
    return out.sortedByDescending { it.third }.take(cuantas)
}

private fun escala(spanGrados: Double): String {
    val m = spanGrados * 111_320.0
    return if (m >= 1000) "lado ≈ %.1f km".format(m / 1000) else "lado ≈ ${m.roundToInt()} m"
}

private const val NEIGHBOR_TTL_MS = 30L * 60 * 1000
private const val TRES_MESES_MS = 90L * 24 * 60 * 60 * 1000

private fun edadEnlace(cuando: Long): String {
    if (cuando <= 0) return "fecha desconocida"
    val segundos = ((System.currentTimeMillis() - cuando).coerceAtLeast(0L) / 1000L)
    return when {
        segundos < 60 -> "hace ${segundos}s"
        segundos < 60 * 60 -> "hace ${segundos / 60} min"
        segundos < 24 * 60 * 60 -> "hace ${segundos / 3600} h"
        else -> "hace ${segundos / 86_400} días"
    }
}

private fun esVieja(cuando: Long) =
    cuando > 0 && System.currentTimeMillis() - cuando > TRES_MESES_MS

private fun antiguedad(cuando: Long): String {
    if (cuando == 0L) return "nunca"
    val dias = (System.currentTimeMillis() - cuando) / (24 * 60 * 60 * 1000)
    return when {
        dias <= 0 -> "hoy"
        dias == 1L -> "ayer"
        dias < 30 -> "hace $dias días"
        dias < 365 -> "hace ${dias / 30} meses"
        else -> "hace más de un año"
    }
}

@ScreenPreview
@Composable
private fun MapScreenPreview() {
    PreviewAppFrame(
        tab = Tab.MAP,
        title = "Mapa",
        subtitle = "2 con posición",
    ) {
        MapScreenContent(
            state = PREVIEW_STATE,
            actions = MapScreenActions(
                connectBle = { _, _, _ -> },
                connectHttp = { _, _ -> },
            ),
        )
    }
}
