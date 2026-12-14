package io.github.mmartinez91.rcr.vm

import io.github.mmartinez91.rcr.core.DatosConfig
import io.github.mmartinez91.rcr.core.Block
import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import io.github.mmartinez91.rcr.core.CamCalib
import io.github.mmartinez91.rcr.core.EnrollRequest
import io.github.mmartinez91.rcr.core.MeshKey
import io.github.mmartinez91.rcr.core.NetworkProfile
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.core.Hello
import io.github.mmartinez91.rcr.core.NodeError
import io.github.mmartinez91.rcr.core.NodeSession
import io.github.mmartinez91.rcr.core.Neighbor
import io.github.mmartinez91.rcr.core.NodeSnapshot
import io.github.mmartinez91.rcr.core.PairingCode
import io.github.mmartinez91.rcr.core.SetResult
import io.github.mmartinez91.rcr.core.Site
import io.github.mmartinez91.rcr.core.TransportKind
import io.github.mmartinez91.rcr.data.NodeStore
import io.github.mmartinez91.rcr.data.PendingChange
import io.github.mmartinez91.rcr.data.SavedNode
import io.github.mmartinez91.rcr.data.SecretBox
import io.github.mmartinez91.rcr.platform.PlatformClient
import io.github.mmartinez91.rcr.platform.PlatformSession
import io.github.mmartinez91.rcr.platform.TenantChoice
import io.github.mmartinez91.rcr.platform.PlatformClient.RemoteNetwork
import io.github.mmartinez91.rcr.platform.PlatformClient.RemoteNode
import io.github.mmartinez91.rcr.transport.BleScanner
import io.github.mmartinez91.rcr.transport.BleTransport
import io.github.mmartinez91.rcr.transport.DiscoveredNode
import io.github.mmartinez91.rcr.transport.HttpTransport
import io.github.mmartinez91.rcr.transport.LanDiscovery
import io.github.mmartinez91.rcr.util.GpsFix
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/** Nodo al que estamos conectados ahora mismo. */
data class Connected(
    val hello: Hello,
    val kind: TransportKind,
    val transportLabel: String,
    val snapshot: NodeSnapshot,
)

/** Una placa sin inicializar, vista desde el movil. */
data class VirginBoard(
    val mac: String,
    val fw: String,
    /** Lo que dice el nodo que le falta. Hoy siempre "enroll". */
    val needs: String,
    val transportLabel: String,
)

/**
 * El resultado de un alta que TODAVIA no se ha confirmado por escrito.
 *
 * Existe como estado y no como mensaje porque un mensaje se descarta al
 * tocar la pantalla, y esto no se puede perder.
 */
data class FreshPairing(
    val nodeId: Int,
    val role: Role,
    val netId: String,
    val netName: String,
    val pairingCode: String,
    /** true cuando ya se guardo en el llavero de este movil. */
    val saved: Boolean,
)

data class UiState(
    val settingsData: Map<PlatformClient.SettingsArea, JSONObject> = emptyMap(),
    val settingsRevision: Int = 0,
    val createdUserCredential: Pair<String, String>? = null,
    val saved: List<SavedNode> = emptyList(),
    val discovered: List<DiscoveredNode> = emptyList(),
    val scanning: Boolean = false,
    val pendingCount: Int = 0,
    /** true cuando el usuario ha elegido invitado o ha entrado en RCR. */
    val accessGranted: Boolean = false,
    val guestAccess: Boolean = false,
    val platformUser: String = "",
    val platformLoggedIn: Boolean = false,
    /** Con quien se ha entrado: cliente y rol. null si no hay sesion. */
    val platformSession: PlatformSession? = null,
    val choosingTenant: Boolean = false,
    /**
     * Clientes entre los que hay que elegir.
     *
     * No vacia = el login se quedo a medias esperando que se elija uno. Es el
     * caso normal del personal de RCR y de cualquiera con mas de un
     * cliente, no un error.
     */
    val tenantChoices: List<TenantChoice> = emptyList(),
    /** Inventario remoto del cliente seleccionado en la sesión. */
    val remoteNetworks: List<RemoteNetwork> = emptyList(),
    val remoteNodes: List<RemoteNode> = emptyList(),
    /** Redes creadas en este movil, listas para volcar en placas virgenes. */
    val networks: List<NetworkProfile> = emptyList(),
    /** La red con la que se despliega ahora. */
    val activeNetwork: NetworkProfile? = null,
    /**
     * La placa virgen a la que se esta conectado, si la hay.
     *
     * Separado de `connected` a proposito: una placa virgen no tiene estado
     * que leer (el firmware rechaza get con "needsinit"), asi que no cabe en
     * un Connected, que asume un nodo con ficha.
     */
    val virginBoard: VirginBoard? = null,
    /**
     * El codigo de emparejamiento recien salido de un alta.
     *
     * Mientras esto no sea null, la pantalla NO deja seguir. El nodo se
     * reinicia despues de contestar y este codigo es lo unico que permite
     * volver a entrar: sin el, la placa solo se recupera por el puerto serie
     * o con otro reset de fabrica.
     */
    val freshPairing: FreshPairing? = null,
    /**
     * Identidad de la sesion abierta. Cambia con CADA conexion y vuelve a null
     * al desconectar.
     *
     * No basta con un booleano "hay conexion": conectar a otro nodo sin pasar
     * por desconectado no cambiaria el booleano, y la pantalla que navega a
     * partir de el no se relanzaria. Asi quedaba la pantalla del nodo
     * inalcanzable con una sesion viva por detras.
     */
    val sessionId: Int? = null,
    /** Texto de la operacion en curso, o null si no hay ninguna. */
    val busy: String? = null,
    val message: String? = null,
    val error: String? = null,
    val connected: Connected? = null,
) {
    val isConnected: Boolean get() = connected != null
}

/**
 * Todo el estado de la app en un sitio.
 *
 * Un solo ViewModel y no uno por pantalla: la app tiene tres pantallas y una
 * sola cosa importante en curso a la vez (una sesion con un nodo). Repartirlo
 * obligaria a compartir la sesion entre ViewModels, que es exactamente el
 * enredo que no compensa aqui.
 */
class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val store = NodeStore(app)
    private val platform = PlatformClient(store)
    val bleScanner = BleScanner(app)
    private val lanDiscovery = LanDiscovery(app)

    private val _state = MutableStateFlow(UiState())
    val state: StateFlow<UiState> = _state.asStateFlow()

    private var session: NodeSession? = null
    private var sessionSeq = 0
    private var bleScanJob: Job? = null
    private var lanScanJob: Job? = null

    init {
        reloadLocal()
        if (platform.loggedIn) refreshPlatformInventory()
    }

    // --- estado local ------------------------------------------------------

    private fun reloadLocal() {
        if (_state.value.platformSession != platform.session) {
            _state.value = _state.value.copy(settingsData = emptyMap(), createdUserCredential = null,
                remoteNetworks = emptyList(), remoteNodes = emptyList())
        }
        _state.value = _state.value.copy(
            saved = store.nodes(),
            pendingCount = store.pendingCount(),
            accessGranted = _state.value.accessGranted || platform.loggedIn,
            guestAccess = if (platform.loggedIn) false else _state.value.guestAccess,
            platformUser = store.platformUser,
            platformLoggedIn = platform.loggedIn,
            platformSession = platform.session,
            networks = store.networks(),
            activeNetwork = store.network(store.activeNetwork),
        )
    }

    fun dismissMessage() {
        _state.value = _state.value.copy(message = null, error = null)
    }

    private fun say(text: String) {
        _state.value = _state.value.copy(message = text, error = null)
    }

    private fun fail(text: String) {
        _state.value = _state.value.copy(error = text, message = null)
    }

    /**
     * Envoltura de toda operacion de red: marca "ocupado", traduce el error y
     * lo deja siempre limpio. Sin esto, cada boton repite el mismo try/catch y
     * antes o despues uno se olvida de quitar el "ocupado" en el camino malo.
     */
    private fun work(what: String, block: suspend () -> Unit) {
        if (_state.value.busy != null) return
        viewModelScope.launch {
            _state.value = _state.value.copy(busy = what, error = null, message = null)
            try {
                block()
            } catch (e: NodeError) {
                fail(e.message ?: "error del nodo")
            } catch (e: IOException) {
                fail(e.message ?: "no se pudo hablar con el nodo")
            } catch (e: IllegalStateException) {
                fail(e.message ?: "estado inesperado")
            } finally {
                _state.value = _state.value.copy(busy = null)
            }
        }
    }

    // --- descubrimiento ----------------------------------------------------

    fun startScan() {
        if (_state.value.scanning) return
        _state.value = _state.value.copy(scanning = true, discovered = emptyList())

        bleScanJob = viewModelScope.launch {
            bleScanner.scan()
                .catch { e -> fail(e.message ?: "el escaneo Bluetooth falló") }
                .collect { merge(it, TransportKind.BLE) }
        }
        lanScanJob = viewModelScope.launch {
            lanDiscovery.scan()
                .catch { /* mDNS ausente no es un error que contar al tecnico */ }
                .collect { merge(it, TransportKind.WIFI) }
        }
    }

    fun stopScan() {
        bleScanJob?.cancel()
        lanScanJob?.cancel()
        bleScanJob = null
        lanScanJob = null
        _state.value = _state.value.copy(scanning = false)
    }

    private fun merge(found: List<DiscoveredNode>, kind: TransportKind) {
        val others = _state.value.discovered.filter { it.kind != kind }
        _state.value = _state.value.copy(
            discovered = (others + found).sortedWith(
                compareBy({ it.nodeId.takeIf { n -> n > 0 } ?: 9999 }, { it.kind.name })
            )
        )
    }

    fun isPaired(nodeId: Int) = store.isPaired(nodeId)

    // --- emparejamiento ----------------------------------------------------

    /**
     * Guarda el codigo de un nodo. Devuelve el motivo si no se pudo, o null si
     * fue bien: la pantalla necesita el mensaje junto al campo, no en un
     * banner al otro lado.
     */
    fun pair(nodeId: Int, code: String, label: String, role: Int): String? {
        if (nodeId !in 1..0xFFFE) return "El ID del nodo tiene que estar entre 1 y 65534"
        val key = PairingCode.parse(code)
            ?: return "El código son 32 caracteres hexadecimales (8 grupos de 4)"
        val saved = store.pair(
            SavedNode(nodeId = nodeId, label = label.trim(), role = role), key
        )
        if (!saved) {
            // No es un codigo mal teclado: es el llavero del movil. Decirlo,
            // porque el remedio es el contrario (reiniciar el telefono, no
            // volver a teclear 32 caracteres).
            return "El llavero del móvil no aceptó la clave. Reinicia el teléfono " +
                "y vuelve a intentarlo."
        }
        reloadLocal()
        return null
    }

    fun forget(nodeId: Int) {
        if (_state.value.connected?.hello?.id == nodeId) disconnect()
        // Olvidar el nodo olvida tambien su vinculo Bluetooth (firmware con
        // LE Secure Connections): si no, queda un vinculo huerfano en Android
        // y, al volver a emparejar tras regrabar la placa, uno viejo que ya
        // no vale.
        val mac = _state.value.saved.firstOrNull { it.nodeId == nodeId }?.bleAddress
        val vinculoBorrado = mac?.let { bleScanner.deviceFor(it) }
            ?.let { BleTransport.quitarVinculo(it) } ?: true
        store.forget(nodeId)
        reloadLocal()
        say(
            "Nodo $nodeId olvidado. Los cambios pendientes de subir se mantienen." +
                if (vinculoBorrado) "" else " Borra también su vínculo en Ajustes de " +
                    "Android › Bluetooth."
        )
    }

    // --- conexion ----------------------------------------------------------

    /** El velo de "ocupado" pasa a decir que hay que mirar la OLED. */
    private fun avisarPin() {
        _state.value = _state.value.copy(busy = "Teclea el PIN que muestra la pantalla del nodo")
    }

    /** Conecta por BLE a una MAC concreta. */

    fun connectBle(nodeId: Int, address: String, name: String) {
        val key = store.configKey(nodeId) ?: run {
            fail("Ese nodo no está emparejado: teclea antes su código")
            return
        }
        val device = bleScanner.deviceFor(address) ?: run {
            fail("Dirección Bluetooth invalida")
            return
        }
        val app = getApplication<Application>()
        // La busqueda BLE se para ANTES de conectar, no despues de lograrlo:
        // conectar con un escaneo LOW_LATENCY en marcha es la causa mas
        // comun del error 133 en moviles Samsung.
        stopScan()
        openSession(
            NodeSession(BleTransport(app, device, name, onPinRequested = ::avisarPin), key),
            nodeId, address, null,
        )
    }

    /** Conecta por WiFi a un host (IP, nombre mDNS, o 192.168.4.1 del AP). */
    fun connectHttp(nodeId: Int, host: String) {
        val key = store.configKey(nodeId) ?: run {
            fail("Ese nodo no está emparejado: teclea antes su código")
            return
        }
        store.lastManualHost = host
        openSession(NodeSession(HttpTransport(host), key), nodeId, null, host)
    }

    private fun openSession(
        newSession: NodeSession,
        expectedId: Int,
        bleAddress: String?,
        host: String?,
    ) {
        work("Conectando…") {
            // Se suelta lo anterior y se BORRA `connected` con ello, antes de
            // intentar lo nuevo. Si la conexion nueva falla a mitad (por
            // ejemplo al leer el estado), no puede quedar en pantalla un nodo
            // cuya sesion ya esta cerrada: con la pantalla mostrando el nodo 12
            // y `session` apuntando al 9, un "guardar posicion" escribiria las
            // coordenadas del 12 DENTRO del 9, y encolaria para la plataforma
            // esas coordenadas atribuidas al 12. Los dos postes mal situados a
            // la vez.
            session?.close()
            session = null
            _state.value = _state.value.copy(connected = null, sessionId = null)

            session = newSession
            abrirOSoltar(newSession) { abreFicha(newSession, expectedId, bleAddress, host) }
        }
    }

    /**
     * Ejecuta la apertura y, si falla en CUALQUIER punto (codigo rechazado,
     * lectura del estado, cancelacion), cierra la conexion nueva antes de
     * propagar el error.
     *
     * Por que: `session` se asigna antes de autenticar, y un fallo dejaba la
     * conexion GATT abierta y huerfana, con `connected` a null (la pantalla no
     * la ensena, nada la cierra). Mientras dura, el nodo no anuncia por BLE:
     * desaparecia de las busquedas del movil y del PC hasta matar la app.
     */
    private suspend fun abrirOSoltar(newSession: NodeSession, block: suspend () -> Unit) {
        try {
            block()
        } catch (e: Throwable) {
            if (session === newSession) session = null
            runCatching { newSession.close() }
            throw e
        }
    }

    private suspend fun abreFicha(
        newSession: NodeSession,
        expectedId: Int,
        bleAddress: String?,
        host: String?,
    ) {
        val hello = newSession.connect()

        // El codigo se deriva del nodeId. Si el nodo que contesta tiene
        // otro ID, la autenticacion habria fallado; llegar aqui con un ID
        // distinto solo puede pasar si alguien cambio el ID y guardo el
        // codigo viejo bajo el nuevo. Avisar es mas util que fingir.
        if (hello.id != expectedId) {
            say("Ojo: esperaba el nodo $expectedId y contestó el ${hello.id}")
        }

        store.noteReached(hello.id, bleAddress, host)
        var snap = newSession.getAll()
        // La tabla de vecinos es una lectura local del nodo (no provoca
        // tráfico LoRa). Se toma al conectar para que el mapa se vaya
        // completando de forma natural, sin obligar al técnico a recordar
        // una acción adicional en cada poste.
        try {
            val neighbors = newSession.neighbors()
            snap = snap.copy(neighbors = neighbors)
            store.noteNeighbors(hello.id, neighbors)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // Un firmware antiguo puede no exponer esta acción. Eso no
            // debe impedir abrir la ficha ni borrar la última topología.
        }
        // Se apunta la posicion leida para que el croquis del mapa exista
        // sin cobertura. Es una copia mas, asi que lleva fecha: ver el
        // comentario de SavedNode.notePosition.
        snap.site?.let { s ->
            store.notePosition(hello.id, s.lat, s.lon, s.towerM)
        }
        _state.value = _state.value.copy(
            connected = Connected(
                hello = hello,
                kind = newSession.transport.kind,
                transportLabel = newSession.transport.label,
                snapshot = snap,
            ),
            sessionId = ++sessionSeq,
        )
        reloadLocal()
        stopScan()
    }

    fun disconnect() {
        session?.close()
        session = null
        _state.value = _state.value.copy(connected = null, sessionId = null)
    }

    fun refresh() {
        if (session == null) return
        work("Leyendo el nodo…") {
            val snap = requireCoherentSession().getAll()
            _state.value = _state.value.copy(
                connected = _state.value.connected?.let { it.copy(snapshot = conDatos(snap, it.snapshot)) }
            )
        }
    }

    /**
     * Devuelve la sesion abierta SOLO si es la del nodo que la pantalla esta
     * mostrando.
     *
     * Defensa en profundidad, no la barrera principal: el protocolo no lleva el
     * id del nodo en cada peticion, asi que nada impediria escribir en un nodo
     * lo que la pantalla dice de otro. Dos lineas convierten una escritura
     * silenciosa en el poste equivocado en un mensaje de error.
     */
    private fun requireCoherentSession(): NodeSession {
        val s = session ?: throw IllegalStateException("sin conexión con el nodo")
        val shown = _state.value.connected?.hello?.id
        val open = s.hello?.id
        if (shown == null || open == null || shown != open) {
            throw IllegalStateException(
                "la sesión abierta (nodo ${open ?: "?"}) no es la del nodo en " +
                    "pantalla (${shown ?: "?"}). Reconecta antes de escribir."
            )
        }
        return s
    }

    // --- escrituras --------------------------------------------------------

    private suspend fun applyAndReread(
        settings: JSONObject? = null,
        site: JSONObject? = null,
        cams: JSONArray? = null,
        prov: JSONObject? = null,
    ): SetResult {
        val s = requireCoherentSession()
        val result = s.set(settings = settings, site = site, cams = cams, prov = prov)

        // Releer siempre: la pantalla ensena lo que el nodo dice que tiene, no
        // lo que la app cree haber escrito. Un rechazo silencioso que se
        // quedara pintado como aplicado es el peor final posible.
        val snap = s.getAll()
        _state.value = _state.value.copy(
            connected = _state.value.connected?.let { it.copy(snapshot = conDatos(snap, it.snapshot)) }
        )

        val note = buildString {
            append(result.summary)
            if (result.rejected.isNotEmpty()) {
                append(" — rechazado: ")
                append(result.rejected.joinToString(", ") { "${it.first} (${it.second})" })
            }
            if (result.rebootNeeded) append(". Hay cambios que exigen reiniciar el nodo.")
        }
        if (result.rejected.isEmpty() && result.ok) say(note) else fail(note)
        return result
    }

    // --- seccion datos: canales Modbus y puerto RS-485 -------------------------

    /**
     * getAll() no trae la seccion datos (el nodo no la incluye en "all"). Sin
     * esto, Actualizar en la pestana Estado o guardar un ajuste dejaba datos
     * en null: la pestana Datos aparecia vacia y se perdia el borrador.
     */
    private fun conDatos(nuevo: NodeSnapshot, viejo: NodeSnapshot): NodeSnapshot =
        nuevo.copy(datos = nuevo.datos ?: viejo.datos, lecturas = nuevo.lecturas ?: viejo.lecturas)

    /** Lee configuracion y lecturas. Un firmware sin la seccion deja datos en null. */
    fun loadDatos() {
        if (session == null) return
        work("Leyendo canales…") {
            val d = requireCoherentSession().get(Block.DATOS, Block.LECTURAS)
            _state.value = _state.value.copy(
                connected = _state.value.connected?.let {
                    it.copy(snapshot = it.snapshot.copy(datos = d.datos, lecturas = d.lecturas))
                }
            )
            if (d.datos == null) {
                fail("Este nodo no tiene canales configurables: su firmware es anterior. " +
                    "Hay que actualizarlo por USB.")
            }
        }
    }

    /** Solo los valores en vivo: lo que se pulsa una y otra vez junto al sensor. */
    fun readLecturas() {
        if (session == null) return
        work("Leyendo valores…") {
            val d = requireCoherentSession().get(Block.LECTURAS)
            _state.value = _state.value.copy(
                connected = _state.value.connected?.let {
                    it.copy(snapshot = it.snapshot.copy(lecturas = d.lecturas))
                }
            )
        }
    }

    /**
     * Escribe la configuracion ENTERA de la seccion: modo, bus, tunel y lista
     * de canales. La lista se sustituye entera en el nodo o no se toca (si un
     * canal no valida, el nodo rechaza la lista y dice que campo). Despues se
     * relee, como en el resto de escrituras: la pantalla ensena lo que el nodo
     * tiene, no lo que la app cree haber mandado.
     */
    fun saveDatos(cfg: DatosConfig) {
        work("Guardando canales…") {
            val s = requireCoherentSession()
            val canales = JSONArray()
            cfg.canales.forEach { canales.put(it.toJson()) }
            val datos = JSONObject()
                .put("modo", cfg.modo.wire)
                .put("bus", JSONObject()
                    .put("baudios", cfg.baudios)
                    .put("muestreoS", cfg.muestreoS)
                    .put("intervaloS", cfg.intervaloS)
                    .put("presupuesto", cfg.presupuesto))
                .put("tunel", JSONObject()
                    .put("baudios", cfg.tunelBaudios)
                    .put("destino", cfg.tunelDestino))
                .put("canales", canales)
            // Lo del contrato v3 solo viaja si ha cambiado: un firmware v2 no lo
            // conoce, y en la placa base el nodo rechaza los pines del GPS aunque
            // nadie los haya tocado.
            val antes = _state.value.connected?.snapshot?.datos
            if (cfg.v3) {
                if (cfg.placa != antes?.placa) datos.put("placa", cfg.placa)
                if (antes == null || cfg.gpsRx != antes.gpsRx || cfg.gpsTx != antes.gpsTx ||
                    cfg.gpsBaudios != antes.gpsBaudios || cfg.gpsEsperaS != antes.gpsEsperaS) {
                    datos.put("gps", JSONObject().put("rx", cfg.gpsRx).put("tx", cfg.gpsTx)
                        .put("baudios", cfg.gpsBaudios).put("esperaS", cfg.gpsEsperaS))
                }
                if (antes == null || cfg.cicloS != antes.cicloS || cfg.ventanaS != antes.ventanaS) {
                    datos.put("dormido", JSONObject().put("cicloS", cfg.cicloS)
                        .put("ventanaS", cfg.ventanaS))
                }
            }
            val result = s.set(datos = datos)
            val d = s.get(Block.DATOS, Block.LECTURAS)
            _state.value = _state.value.copy(
                connected = _state.value.connected?.let {
                    it.copy(snapshot = it.snapshot.copy(datos = d.datos, lecturas = d.lecturas))
                }
            )
            val note = buildString {
                append(result.summary)
                if (result.rejected.isNotEmpty()) {
                    append(" — rechazado: ")
                    append(result.rejected.joinToString(", ") { "${it.first} (${it.second})" })
                    if (result.rejected.any { it.first.startsWith("datos.canales") }) {
                        append(". La lista de canales NO se ha cambiado: el nodo la acepta " +
                            "entera o no la toca.")
                    }
                }
            }
            if (result.rejected.isEmpty() && result.ok) say(note) else fail(note)
        }
    }

    fun saveSettings(changes: JSONObject) {
        if (changes.length() == 0) return
        work("Guardando ajustes…") { applyAndReread(settings = changes) }
    }

    /**
     * Escribe la posicion en el nodo y la encola para la plataforma.
     *
     * Las dos cosas, siempre. El nodo es la fuente de verdad, pero es la
     * plataforma la que calcula donde esta el fuego: escribir solo en el nodo
     * deja el sistema estimando con las coordenadas viejas.
     */
    fun savePosition(
        lat: Double,
        lon: Double,
        altM: Int,
        towerM: Double,
        fixSource: Int,
        hAccM: Int,
        name: String,
        notes: String,
    ) {
        work("Escribiendo la posición…") {
            val site = JSONObject()
                .put("lat", lat)
                .put("lon", lon)
                .put("altM", altM)
                .put("towerM", towerM)
                .put("fixSource", fixSource)
                .put("hAccM", hAccM)
                .put("name", name)
                .put("notes", notes)
            val result = applyAndReread(site = site)
            if (!result.applied.any { it.startsWith("site.") }) return@work

            // Se encola lo que el nodo dice tener DESPUES de releerlo, no lo
            // que se le pidio. La aceptacion es parcial a proposito: basta que
            // entre un campo del bloque para que `applied` no este vacio, y
            // encolar entonces los valores pedidos subiria a la plataforma
            // datos que el nodo rechazo. Nodo y plataforma divergirian en
            // silencio, justo en el dato con el que se triangula un fuego.
            val open = _state.value.connected ?: return@work
            val eff = open.snapshot.site ?: return@work
            // Lo EFECTIVO, no lo pedido: si el nodo rechazo la latitud y
            // aceptó el resto, el croquis tiene que dibujar donde el nodo
            // cree que esta.
            store.notePosition(open.hello.id, eff.lat, eff.lon, eff.towerM)
            store.enqueue(
                PendingChange(
                    id = store.nextPendingId(),
                    nodeId = open.hello.id,
                    kind = "site",
                    payload = JSONObject()
                        // El rol va aqui porque la plataforma CREA el nodo si no
                        // lo conocia, y su columna role es NOT NULL. Sale del
                        // hello ya autenticado: adivinarlo metaria un repetidor
                        // en la base de datos marcado como camara.
                        .put("role", open.hello.role.code)
                        .put("name", eff.name)
                        .put("lat", eff.lat)
                        .put("lon", eff.lon)
                        .put("altM", eff.altM)
                        .put("towerM", eff.towerM)
                        .put("notes", eff.notes),
                )
            )
            reloadLocal()
        }
    }

    fun applyFix(fix: GpsFix, current: Site) {
        savePosition(
            lat = fix.lat,
            lon = fix.lon,
            altM = fix.altM.toInt(),
            towerM = current.towerM,
            fixSource = fix.source.code,
            hAccM = fix.accM.toInt().coerceIn(0, 255),
            name = current.name,
            notes = current.notes,
        )
    }

    fun saveCam(cam: CamCalib) {
        work("Guardando la cámara ${cam.id}…") {
            val entry = JSONObject()
                .put("id", cam.id)
                .put("label", cam.label)
                .put("azimuthDeg", cam.azimuthDeg)
                .put("tiltDeg", cam.tiltDeg)
                .put("fovHDeg", cam.fovHDeg)
                .put("fovVDeg", cam.fovVDeg)
                .put("resX", cam.resX)
                .put("resY", cam.resY)
            val result = applyAndReread(cams = JSONArray().put(entry))
            if (!result.applied.any { it.startsWith("cams.${cam.id}.") }) return@work

            // Igual que en la posicion: lo releido, no lo pedido. Un azimut
            // rechazado por el nodo y subido a la plataforma son grados de
            // error en la direccion desde la que se proyecta el rayo.
            val open = _state.value.connected ?: return@work
            val eff = open.snapshot.cams.firstOrNull { it.id == cam.id } ?: return@work
            store.enqueue(
                PendingChange(
                    id = store.nextPendingId(),
                    nodeId = open.hello.id,
                    kind = "cam",
                    camId = eff.id,
                    payload = JSONObject()
                        .put("label", eff.label)
                        .put("azimuthDeg", eff.azimuthDeg)
                        .put("tiltDeg", eff.tiltDeg)
                        .put("fovHDeg", eff.fovHDeg)
                        .put("fovVDeg", eff.fovVDeg)
                        .put("resX", eff.resX)
                        .put("resY", eff.resY),
                )
            )
            reloadLocal()
        }
    }

    /**
     * Lleva el nodo a otra red de malla.
     *
     * Cuatro reglas, todas del contrato seccion 9.2:
     *
     *  1. La frase de paso NO se guarda: entra por parametro, se usa en la
     *     llamada y se va con ella. No al llavero, no a preferencias.
     *  2. El codigo nuevo llega en la misma respuesta y se guarda AQUI mismo,
     *     antes de que nadie reinicie: despues, el viejo no vale y el nodo solo
     *     se recupera por serie.
     *  3. Se avisa de que los demas nodos siguen en la red anterior.
     *  4. Al cambiar la red cambia la clave: el emparejamiento se reescribe.
     */
    fun changeMeshNetwork(netName: String, passphrase: String) {
        val open = _state.value.connected ?: return
        work("Cambiando la red de malla…") {
            val s = requireCoherentSession()
            val result = s.set(
                mesh = JSONObject()
                    .put("netName", netName)
                    .put("passphrase", passphrase)
                    .put("confirm", true)
            )
            if (!result.ok || result.newPairingCode.isEmpty()) {
                val why = result.rejected.joinToString(", ") { "${it.first} (${it.second})" }
                fail(
                    "El nodo no aceptó el cambio de red" +
                        if (why.isNotEmpty()) ": $why" else ""
                )
                return@work
            }

            val key = PairingCode.parse(result.newPairingCode)
            if (key == null) {
                fail(
                    "El nodo dio un código nuevo ilegible: ${result.newPairingCode}. " +
                        "APUNTALO antes de reiniciar el nodo."
                )
                return@work
            }
            val saved = store.node(open.hello.id)?.let { store.pair(it, key) } ?: false
            reloadLocal()

            val snap = s.getAll()
            _state.value = _state.value.copy(
                connected = _state.value.connected?.let { it.copy(snapshot = conDatos(snap, it.snapshot)) }
            )

            if (saved) {
                say(
                    "Red cambiada a '$netName' (huella ${result.newNetId}). El código " +
                        "nuevo ya está guardado en este móvil. Reinicia el nodo para " +
                        "aplicarlo; los demas nodos siguen en la red anterior hasta " +
                        "que les hagas lo mismo."
                )
            } else {
                fail(
                    "Red cambiada, pero NO se pudo guardar el código nuevo en este " +
                        "móvil. APUNTALO ahora: ${result.newPairingCode}"
                )
            }
        }
    }

    /**
     * Escribe la provision y, si hace falta, los ajustes que la acompanan, EN
     * UNA SOLA OPERACION.
     *
     * `settings` existe por el SSID: el firmware lo acepta en `settings`, no en
     * `prov`. Antes la pantalla resolvia eso llamando primero a saveSettings y
     * despues aqui, y la segunda llamada se perdia: work() vuelve en cuanto ve
     * `busy != null`, y con Dispatchers.Main.immediate el cuerpo del launch ya
     * ha puesto `busy` antes de devolver el control al onClick. Se escribia el
     * SSID, se vaciaban igualmente los campos de clave y token, y el mensaje
     * decia que habia ido bien.
     *
     * En una sola operacion tambien es un unico `set` en el nodo, un unico
     * releer y un unico mensaje: si el nodo rechaza algo, se ve de que campo
     * habla.
     */
    fun saveProvisioning(fields: JSONObject, settings: JSONObject? = null) {
        val hayProv = fields.length() > 0
        val hayAjustes = settings != null && settings.length() > 0
        if (!hayProv && !hayAjustes) return
        work("Escribiendo la provisión…") {
            applyAndReread(
                settings = if (hayAjustes) settings else null,
                prov = if (hayProv) fields else null,
            )
        }
    }

    // --- acciones ----------------------------------------------------------

    fun runAction(action: String, label: String, extras: JSONObject? = null) {
        val s = session ?: return
        work(label) {
            val res = s.act(action, extras)
            when (action) {
                "testAlarm" -> say(
                    "Alarma SIMULADA emitida (evento ${res.optInt("eventId")}). " +
                        "La plataforma no avisa a emergencias."
                )
                "neighbors" -> {
                    val list = Neighbor.listFrom(res.optJSONArray("neighbors"))
                    val current = _state.value.connected
                    if (current != null) {
                        store.noteNeighbors(current.hello.id, list)
                        _state.value = _state.value.copy(
                            connected = current.copy(
                                snapshot = current.snapshot.copy(neighbors = list)
                            )
                        )
                        reloadLocal()
                    }
                    say("${list.size} vecinos, ${list.count { it.hearsMe }} confirman oirte")
                }
                "reboot" -> {
                    say("Nodo reiniciando. Vuelve a conectar en unos segundos.")
                    disconnect()
                }
                "apOn" -> say(
                    "AP levantado: ${res.optString("apSsid")}. " +
                        "El anuncio Bluetooth se detiene mientras este activo."
                )
                else -> say("Hecho: $label")
            }
            if (action != "reboot" && action != "neighbors") refresh()
        }
    }

    // --- redes de malla ----------------------------------------------------

    /**
     * Crea una red: se teclea la frase UNA VEZ y se vuelca en tantas placas
     * como haga falta.
     *
     * POR QUE ESTO ES MEJOR QUE TECLEARLA EN CADA PLACA
     * La clave sale de PBKDF2(frase, nombre). Dos placas con frases que
     * difieren en un caracter obtienen dos claves distintas, y el sintoma no
     * es un error: cada placa arranca, transmite y NO OYE a las demas, porque
     * el MIC de las tramas ajenas no le cuadra. Seis nodos encendidos, con
     * bateria y con GPS, y una central que no recibe ninguna alarma. Teclearla
     * una vez elimina esa clase de fallo entera.
     *
     * @param escrow sube la frase a la plataforma como copia de seguridad.
     */
    fun createNetwork(
        netName: String,
        passphrase: String,
        escrow: Boolean,
    ) {
        val problemas = MeshKey.problems(netName, passphrase)
        if (problemas.isNotEmpty()) {
            fail(problemas.joinToString("; ") { "${it.campo}: ${it.porQue}" })
            return
        }
        work("Creando la red…") {
            val key = MeshKey.derive(netName, passphrase)
            val huella = MeshKey.fingerprint(key)
            val id = NetworkProfile.idFor(netName, huella)

            if (store.network(id) != null) {
                fail("Ya existe esa red en este móvil (huella $huella)")
                return@work
            }

            var perfil = NetworkProfile(
                id = id,
                netName = netName,
                netId = huella,
                tenant = store.platformTenant,
                tenantName = store.platformTenantName,
            )

            // Primero la plataforma: si el inventario no acepta la red, es
            // mejor saberlo ahora que con seis placas ya enroladas.
            var avisoNube = ""
            if (escrow) {
                if (!platform.loggedIn) {
                    avisoNube = " La copia en la plataforma NO se hizo: no hay sesión."
                } else if (!platform.role.canCreateNetwork) {
                    avisoNube = " La copia en la plataforma NO se hizo: hace falta " +
                        "rol de administrador."
                } else if (!platform.escrowAvailable()) {
                    avisoNube = " La copia en la plataforma NO se hizo: el servidor " +
                        "no tiene la custodia de claves configurada."
                } else {
                    try {
                        val slug = platform.createNetwork(id, netName)
                        platform.escrowStore(slug, netName, huella, passphrase)
                        perfil = perfil.copy(escrowed = true)
                    } catch (e: IOException) {
                        // No se aborta: la red local es valida y desplegable.
                        // Perderla porque la nube dijo que no seria peor.
                        avisoNube = " La copia en la plataforma falló: " +
                            "${e.message}. La red sirve igual; reintentalo desde " +
                            "Redes cuando haya cobertura."
                    }
                }
            }

            if (!store.saveNetwork(perfil, passphrase)) {
                fail(
                    "El llavero del móvil no aceptó la frase de paso, así que la " +
                        "red NO se ha guardado. Media red guardada seria peor: la " +
                        "app ofreceria desplegarla y fallaria delante del poste."
                )
                return@work
            }
            store.activeNetwork = perfil.id
            reloadLocal()
            say(
                "Red \"$netName\" creada, huella $huella." +
                    (if (perfil.escrowed) " Copia guardada en la plataforma." else "") +
                    avisoNube
            )
        }
    }

    fun selectNetwork(id: String) {
        store.activeNetwork = id
        reloadLocal()
        val n = store.network(id)
        say("Desplegando con \"${n?.netName ?: id}\" (huella ${n?.netId ?: "?"})")
    }

    fun forgetNetwork(id: String) {
        val n = store.network(id)
        store.forgetNetwork(id)
        if (store.activeNetwork == id) store.activeNetwork = ""
        reloadLocal()
        say(
            "Red \"${n?.netName ?: id}\" borrada de este móvil. Los nodos que " +
                "ya están en ella siguen funcionando."
        )
    }

    /**
     * Reintenta la copia en la plataforma de una red ya creada.
     *
     * Existe porque la creacion no aborta si la nube falla: la red local es
     * valida y desplegable, y perderla por no haber cobertura en el monte
     * seria absurdo. Esto es la segunda mitad de esa decision.
     */
    fun escrowNetwork(id: String) {
        val perfil = store.network(id) ?: return
        val frase = store.passphrase(id) ?: run {
            fail("Este móvil ya no tiene la frase de esa red: no hay nada que subir")
            return
        }
        work("Subiendo la copia…") {
            if (!platform.escrowAvailable()) {
                fail("El servidor no tiene la custodia de claves configurada")
                return@work
            }
            val slug = try {
                platform.createNetwork(perfil.id, perfil.netName)
            } catch (e: IOException) {
                perfil.id   // ya existia; se sigue con el mismo slug
            }
            platform.escrowStore(slug, perfil.netName, perfil.netId, frase)
            store.upsertNetwork(perfil.copy(escrowed = true))
            reloadLocal()
            say("Copia de \"${perfil.netName}\" guardada en la plataforma")
        }
    }

    /**
     * Recupera de la plataforma una red que este movil no tiene.
     *
     * Es el caso de "movil nuevo" y el de "el cliente perdio la frase". Exige
     * rol de administrador en el servidor, y el acceso queda registrado.
     */
    fun recoverNetwork(networkSlug: String, reason: String) {
        work("Recuperando la frase…") {
            val r = platform.escrowRead(networkSlug, reason)
            val key = MeshKey.derive(r.netName, r.passphrase)
            val huella = MeshKey.fingerprint(key)
            if (huella != r.fingerprint) {
                // La plataforma guarda la huella junto a la frase. Si al
                // rederivar no cuadra, lo guardado no es lo que se cree, y
                // desplegar con ello dejaria placas fuera de la red.
                fail(
                    "Lo recuperado NO cuadra: la plataforma dice huella " +
                        "${r.fingerprint} y la frase da $huella. No se " +
                        "despliega nada con esto."
                )
                return@work
            }
            val perfil = NetworkProfile(
                id = NetworkProfile.idFor(r.netName, huella),
                netName = r.netName,
                netId = huella,
                tenant = store.platformTenant,
                tenantName = store.platformTenantName,
                escrowed = true,
            )
            if (!store.saveNetwork(perfil, r.passphrase)) {
                fail("El llavero del móvil no aceptó la frase")
                return@work
            }
            store.activeNetwork = perfil.id
            reloadLocal()
            say("Red \"${r.netName}\" recuperada (huella $huella). ${r.warning}")
        }
    }

    // --- placas virgenes ---------------------------------------------------

    /**
     * Conecta a una placa SIN INICIALIZAR.
     *
     * No pasa por openSession porque esa funcion lee el estado del nodo justo
     * despues de conectar, y una placa virgen rechaza cualquier lectura con
     * "needsinit". Intentarlo daria un error donde no hay ninguno: el estado
     * virgen es un camino normal.
     */
    fun connectVirginBle(address: String, name: String) {
        val device = bleScanner.deviceFor(address) ?: run {
            fail("Dirección Bluetooth invalida")
            return
        }
        val app = getApplication<Application>()
        stopScan()
        openVirgin(NodeSession(BleTransport(app, device, name, onPinRequested = ::avisarPin), null))
    }

    fun connectVirginHttp(host: String) {
        store.lastManualHost = host
        openVirgin(NodeSession(HttpTransport(host), null))
    }

    private fun openVirgin(newSession: NodeSession) {
        work("Conectando con la placa…") {
            session?.close()
            session = null
            _state.value = _state.value.copy(
                connected = null, sessionId = null, virginBoard = null,
            )
            session = newSession
            val hello = try {
                newSession.connect()
            } catch (e: Throwable) {
                // Mismo motivo que abrirOSoltar: no dejar el GATT colgado.
                if (session === newSession) session = null
                runCatching { newSession.close() }
                throw e
            }
            if (!newSession.needsEnroll) {
                // La placa SI esta inicializada: no es el camino de alta. Se
                // dice cual es, en lugar de dejar al tecnico en una pantalla
                // de alta que el nodo rechazaria con "already".
                session?.close()
                session = null
                fail(
                    "El nodo ${hello.id} ya está dado de alta. Para configurarlo, " +
                        "empareja con su código desde la lista."
                )
                return@work
            }
            _state.value = _state.value.copy(
                virginBoard = VirginBoard(
                    mac = hello.mac,
                    fw = hello.fw,
                    needs = hello.needs,
                    transportLabel = newSession.transport.label,
                ),
                sessionId = ++sessionSeq,
            )
            stopScan()
        }
    }

    /**
     * Da de alta la placa conectada con la red activa.
     *
     * El codigo de alta lo lee el tecnico de la pantalla del propio nodo. Eso
     * es lo que convierte "cualquiera a distancia de radio" en "hay que estar
     * delante del aparato".
     */
    fun enrollVirgin(enrollCode: String, nodeId: Int, role: Role, cameras: Int) {
        val ses = session ?: run { fail("No hay placa conectada"); return }
        val red = store.network(store.activeNetwork) ?: run {
            fail("Elige primero una red, o crea una nueva")
            return
        }
        val frase = store.passphrase(red.id) ?: run {
            fail(
                "Este móvil ya no tiene la frase de \"${red.netName}\". " +
                    "Recuperala de la plataforma antes de desplegar."
            )
            return
        }
        work("Dando de alta…") {
            val res = ses.enroll(
                EnrollRequest(
                    code = enrollCode,
                    netName = red.netName,
                    passphrase = frase,
                    nodeId = nodeId,
                    role = role,
                    cameras = cameras,
                )
            )
            // El codigo se guarda ANTES de decir nada por pantalla. El nodo se
            // esta reiniciando ya; si esto se dejara para despues y la app
            // muriera aqui, la placa quedaria inalcanzable.
            val guardado = store.pair(
                SavedNode(
                    nodeId = res.nodeId,
                    label = "",
                    role = res.role.code,
                    bleAddress = null,
                    host = null,
                ),
                PairingCode.parse(res.pairingCode) ?: ByteArray(0),
            )
            store.upsertNetwork(red.withId(res.nodeId))

            session?.close()
            session = null
            _state.value = _state.value.copy(
                virginBoard = null,
                connected = null,
                sessionId = null,
                freshPairing = FreshPairing(
                    nodeId = res.nodeId,
                    role = res.role,
                    netId = res.netId,
                    netName = red.netName,
                    pairingCode = res.pairingCode,
                    saved = guardado,
                ),
            )
            reloadLocal()
        }
    }

    /** El tecnico confirma que ha anotado el codigo. */
    fun acknowledgePairing() {
        val p = _state.value.freshPairing
        _state.value = _state.value.copy(freshPairing = null)
        if (p != null) say("Nodo ${p.nodeId} dado de alta en ${p.netName}")
    }

    // --- plataforma --------------------------------------------------------

    fun continueAsGuest() {
        loginPending = null
        _state.value = _state.value.copy(
            accessGranted = true,
            guestAccess = true,
            tenantChoices = emptyList(),
            choosingTenant = false,
            message = null,
            error = null,
        )
    }

    fun returnToLogin() {
        stopScan()
        session?.close()
        session = null
        loginPending = null
        _state.value = _state.value.copy(
            accessGranted = false,
            guestAccess = false,
            tenantChoices = emptyList(),
            choosingTenant = false,
            discovered = emptyList(),
            scanning = false,
            connected = null,
            virginBoard = null,
            sessionId = null,
            message = null,
            error = null,
        )
    }

    fun cancelPlatformLogin() {
        loginPending = null
        _state.value = _state.value.copy(
            tenantChoices = emptyList(),
            choosingTenant = false,
            error = null,
        )
    }

    fun refreshPlatformInventory() {
        work("Cargando redes y nodos…") {
            val inventory = platform.inventory()
            _state.value = _state.value.copy(
                remoteNetworks = inventory.networks,
                remoteNodes = inventory.nodes,
            )
        }
    }

    /**
     * La contrasena de la vuelta en curso.
     *
     * Existe porque el login puede necesitar DOS vueltas: la primera dice que
     * clientes hay y la segunda entra en el elegido. Guardarla aqui evita
     * pedirla otra vez despues de elegir, que es lo que haria cualquiera que
     * modelase esto como dos operaciones sueltas.
     *
     * Se limpia en cuanto la sesion esta abierta o el login falla. No va al
     * llavero por esta via: eso lo hace el propio PlatformClient cuando ya hay
     * token.
     */
    private var loginPending: Pair<String, String>? = null

    fun platformLogin(user: String, password: String) {
        work("Entrando en la plataforma…") {
            when (val r = platform.login(user, password)) {
                is PlatformClient.LoginResult.Ready -> {
                    loginPending = null
                    _state.value = _state.value.copy(
                        tenantChoices = emptyList(),
                        choosingTenant = false,
                    )
                    reloadLocal()
                    val inventory = platform.inventory()
                    _state.value = _state.value.copy(
                        accessGranted = true,
                        guestAccess = false,
                        remoteNetworks = inventory.networks,
                        remoteNodes = inventory.nodes,
                    )
                    say("Sesión abierta: ${r.session.summary}")
                }
                is PlatformClient.LoginResult.NeedsTenant -> {
                    loginPending = user to password
                    _state.value = _state.value.copy(
                        tenantChoices = r.tenants,
                        choosingTenant = true,
                    )
                    reloadLocal()
                    say(
                        if (r.tenants.isEmpty()) {
                            "Tu cuenta es de RCR: escribe el cliente en el " +
                                "que quieres entrar"
                        } else {
                            "Elige el cliente (${r.tenants.size} disponibles)"
                        }
                    )
                }
            }
        }
    }

    /** Segunda vuelta del login: entrar en el cliente elegido. */
    fun platformPickTenant(slug: String) {
        val pend = loginPending
        work("Entrando en $slug…") {
            val sesion = if (pend != null) {
                // Todavia no hay token: se completa el login con el cliente.
                val r = platform.login(pend.first, pend.second, slug)
                (r as? PlatformClient.LoginResult.Ready)?.session
                    ?: throw java.io.IOException("la plataforma sigue pidiendo cliente")
            } else {
                // Ya habia sesion: es un cambio de cliente, y emite otro token.
                platform.switchTenant(slug)
            }
            loginPending = null
            _state.value = _state.value.copy(
                tenantChoices = emptyList(),
                choosingTenant = false,
            )
            reloadLocal()
            val inventory = platform.inventory()
            _state.value = _state.value.copy(
                accessGranted = true,
                guestAccess = false,
                remoteNetworks = inventory.networks,
                remoteNodes = inventory.nodes,
            )
            say("Sesión abierta: ${sesion.summary}")
        }
    }

    /**
     * Ofrece cambiar de cliente estando ya dentro.
     *
     * Para el personal de RCR la lista puede venir vacia (no es miembro
     * de ningun cliente), y entonces hay que escribir el slug a mano. Se dice
     * en lugar de enseñar una lista vacia sin explicacion.
     */
    fun platformChangeTenant() {
        work("Buscando clientes…") {
            when (val r = platform.login(
                store.platformUser,
                store.secrets.getString(SecretBox.PLATFORM_PASSWORD) ?: "",
            )) {
                is PlatformClient.LoginResult.NeedsTenant ->
                    _state.value = _state.value.copy(
                        tenantChoices = r.tenants,
                        choosingTenant = true,
                    )
                is PlatformClient.LoginResult.Ready ->
                    say("Tu cuenta solo tiene un cliente: ${r.session.tenantName}")
            }
        }
    }

    fun platformLogout() {
        work("Cerrando sesión…") {
            platform.logout()
            _state.value = _state.value.copy(
                accessGranted = false,
                guestAccess = false,
                choosingTenant = false,
                remoteNetworks = emptyList(),
                remoteNodes = emptyList(),
            )
            reloadLocal()
            say("Sesión de la plataforma cerrada")
        }
    }

    fun syncPlatform() {
        work("Subiendo pendientes…") {
            val report = platform.syncPending()
            reloadLocal()
            if (report.ok) say(report.summary) else fail(report.summary)
        }
    }

    fun pendingChanges() = store.pending()

    fun loadSettings(area: PlatformClient.SettingsArea) {
        work("Cargando configuración…") {
            val data = platform.settings(area)
            _state.value = _state.value.copy(settingsData = _state.value.settingsData + (area to data))
        }
    }

    /**
     * Prueba de un canal de avisos. Va aparte de updatePlatformSettings porque
     * no guarda nada: aquel diria "Configuracion guardada" y aqui lo que
     * importa es si el correo/webhook ACEPTO el mensaje. Un 502 de la
     * plataforma trae el motivo del transporte y sale como error.
     */
    fun testAlertChannel(id: String) {
        work("Enviando aviso de prueba…") {
            platform.updateSettings(PlatformClient.SettingsAction.TEST_CHANNEL, id, JSONObject())
            say("El canal ha aceptado el aviso de prueba")
            try {
                val area = PlatformClient.SettingsAction.TEST_CHANNEL.area
                val data = platform.settings(area)
                _state.value = _state.value.copy(
                    settingsData = _state.value.settingsData + (area to data),
                    settingsRevision = _state.value.settingsRevision + 1,
                )
            } catch (_: IOException) {
                // La prueba salio: no recargar la etiqueta no la convierte en fallo.
            }
        }
    }

    fun updatePlatformSettings(action: PlatformClient.SettingsAction, body: JSONObject, id: String = "") {
        work("Guardando configuración…") {
            val result = platform.updateSettings(action, id, body)
            val password = if (result.isNull("password")) "" else result.optString("password")
            _state.value = _state.value.copy(
                settingsData = _state.value.settingsData - action.area,
                settingsRevision = _state.value.settingsRevision + 1,
                createdUserCredential = if (password.isNotEmpty()) result.optString("email") to password else null,
            )
            say(result.optString("aviso").ifEmpty { "Configuración guardada" })
            // A failed reload must not report a successful write as a failed write.
            try {
                val data = platform.settings(action.area)
                _state.value = _state.value.copy(settingsData = _state.value.settingsData + (action.area to data))
                if (action.area == PlatformClient.SettingsArea.LORAWAN) {
                    val inventory = platform.inventory()
                    _state.value = _state.value.copy(remoteNetworks = inventory.networks, remoteNodes = inventory.nodes)
                }
            } catch (e: IOException) {
                fail("Guardado. No se pudo actualizar la lista: ${e.message}")
            }
        }
    }

    fun acknowledgeUserCredential() {
        _state.value = _state.value.copy(createdUserCredential = null)
    }

    override fun onCleared() {
        stopScan()
        session?.close()
        session = null
        super.onCleared()
    }
}
