package io.github.mmartinez91.rcr.core

import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

enum class TransportKind(val label: String) {
    BLE("Bluetooth"),
    WIFI("WiFi"),
}

/**
 * Un transporte lleva un JSON y devuelve otro. Nada mas.
 *
 * Toda la logica del protocolo (reto-respuesta, sesion, reintentos, parseo)
 * vive en NodeSession, una sola vez, y funciona igual por BLE que por WiFi.
 * Los dos transportes solo se diferencian en como mueven bytes: uno trocea
 * por MTU y espera notificaciones, el otro hace un POST.
 */
interface Transport {
    val kind: TransportKind

    /** Como se identifica en pantalla: "Bluetooth · RCR-CAM1" o "WiFi · 192.168.4.1". */
    val label: String

    /**
     * Token de sesion HTTP. En BLE la sesion ES la conexion y esto se ignora;
     * vive en la interfaz para que NodeSession no tenga que preguntar de que
     * tipo es el transporte que le han dado.
     */
    var session: String?

    suspend fun open()

    /** Una peticion, una respuesta. Lanza IOException si el transporte falla. */
    suspend fun request(json: String): String

    fun close()
}

/**
 * El protocolo de docs/config-link.md, sobre cualquier transporte.
 *
 * Serializa las peticiones con un mutex: el nodo admite una en vuelo y
 * responde `busy` a la segunda. Es mas sencillo esperar aqui que gestionar
 * ese error en cada pantalla.
 */
class NodeSession(
    val transport: Transport,
    /**
     * Clave de configuracion del nodo, o null si todavia no hay.
     *
     * Es nullable porque una placa VIRGEN no tiene codigo de emparejamiento:
     * el codigo se deriva de la clave de la malla, y una placa sin inicializar
     * no esta en ninguna red. Con null solo se puede hacer hello y enroll, que
     * es exactamente lo que el firmware permite en ese estado.
     */
    private val configKey: ByteArray?,
) {
    private val mutex = Mutex()
    private val ridSeq = AtomicInteger(0)

    var hello: Hello? = null
        private set

    val isAuthenticated: Boolean
        get() = authenticated

    /**
     * El nodo esta SIN INICIALIZAR y solo acepta el alta.
     *
     * Se sabe tras el hello, sin gastar un auth. El firmware responde
     * err:"needsinit" a cualquier otra cosa (src/config_link.cpp), asi que
     * intentar autenticarse contra una placa virgen no es un error de red: es
     * preguntar algo que no tiene sentido.
     */
    val needsEnroll: Boolean
        get() = hello?.initialized == false

    private var authenticated = false

    /**
     * Abre el transporte, se presenta y se autentica. Devuelve el `hello`.
     *
     * Un fallo aqui casi siempre significa una de tres cosas, y conviene
     * distinguirlas en el mensaje: no se llega al nodo (transporte), el
     * codigo no es el suyo (`auth`), o el nodo esta bloqueado (`locked`).
     */
    suspend fun connect(): Hello {
        transport.open()
        val h = mutex.withLock { helloLocked() }
        hello = h

        if (h.proto != PROTO_VERSION) {
            // No se aborta: un proto distinto suele seguir entendiendose en lo
            // basico, y dejar al tecnico sin acceso a un nodo por un numero de
            // version es peor que avisarle.
            android.util.Log.w(
                "NodeSession",
                "el nodo habla proto ${h.proto}, la app ${PROTO_VERSION}"
            )
        }
        if (h.challenge.size != 8) {
            throw NodeError("badjson", "reto de ${h.challenge.size} bytes")
        }

        // Placa sin inicializar: aqui se para. No hay clave con la que
        // autenticarse ni sentido en intentarlo, y el nodo solo aceptaria
        // op:"enroll". Quien llama lo ve en needsEnroll y lleva al tecnico al
        // asistente de alta en lugar de ensenarle un error.
        if (!h.initialized) {
            authenticated = false
            return h
        }

        val key = configKey ?: throw NodeError(
            "auth",
            "este nodo no está emparejado en este móvil: teclea antes su código",
        )
        val proof = Cmac.authProof(key, h.challenge)
        val res = mutex.withLock {
            rpcLocked(JSONObject().put("op", "auth").put("proof", Hex.encode(proof)))
        }
        // A partir de aqui la sesion existe: si el nodo vuelve a decir "auth"
        // mas adelante es que caduco, y rpcLocked la renovara solo.
        transport.session = res.optString("session", "").ifEmpty { null }
        authenticated = true
        return h
    }

    /**
     * Da de alta una placa virgen.
     *
     * No necesita sesion ni clave: es la unica operacion, junto al hello, que
     * el firmware admite sin inicializar. Tras contestar, el nodo SE REINICIA
     * solo, asi que la desconexion que viene despues no es un fallo.
     */
    suspend fun enroll(req: EnrollRequest): EnrollResult {
        val problemas = req.validate()
        if (problemas.isNotEmpty()) {
            throw NodeError(
                "invalid",
                problemas.joinToString("; ") { "${it.campo}: ${it.porQue}" },
            )
        }
        return EnrollResult.from(rpc(req.toJson()))
    }

    fun close() {
        transport.session = null
        authenticated = false
        transport.close()
    }

    // --- operaciones -----------------------------------------------------

    suspend fun get(vararg blocks: String): NodeSnapshot {
        val req = JSONObject().put("op", "get").put("what", JSONArray(blocks.toList()))
        val o = rpc(req)
        return NodeSnapshot(
            status = o.optJSONObject(Block.STATUS)?.let { Status.from(it) },
            settings = o.optJSONObject(Block.SETTINGS)?.let { NodeSettings.from(it) },
            site = o.optJSONObject(Block.SITE)?.let { Site.from(it) },
            cams = CamCalib.listFrom(o.optJSONArray(Block.CAMS)),
            net = o.optJSONObject(Block.NET)?.let { NetInfo.from(it) },
            prov = o.optJSONObject(Block.PROV)?.let { Provisioning.from(it) },
            mesh = o.optJSONObject(Block.MESH)?.let { MeshInfo.from(it) },
            datos = o.optJSONObject(Block.DATOS)?.let { DatosConfig.from(it) },
            lecturas = o.optJSONObject(Block.LECTURAS)?.let { Lecturas.from(it) },
        )
    }

    suspend fun getAll(): NodeSnapshot = get(
        Block.STATUS, Block.SETTINGS, Block.SITE, Block.CAMS,
        Block.NET, Block.PROV, Block.MESH,
    )

    /**
     * Escribe. Solo los bloques que se pasen, y dentro de ellos solo las
     * claves presentes: lo que no viaja, no se toca en el nodo.
     *
     * `epoch` es la hora del movil. El nodo no tiene reloj y la necesita para
     * sellar cuando se fijo la posicion y cuando se calibro cada camara.
     */
    suspend fun set(
        settings: JSONObject? = null,
        site: JSONObject? = null,
        cams: JSONArray? = null,
        prov: JSONObject? = null,
        mesh: JSONObject? = null,
        datos: JSONObject? = null,
        save: Boolean = true,
    ): SetResult {
        val req = JSONObject()
            .put("op", "set")
            .put("epoch", System.currentTimeMillis() / 1000)
            .put("save", save)
        settings?.let { req.put("settings", it) }
        site?.let { req.put("site", it) }
        cams?.let { req.put("cams", it) }
        prov?.let { req.put("prov", it) }
        mesh?.let { req.put("mesh", it) }
        datos?.let { req.put("datos", it) }
        // Un `set` sin nada que escribir no se manda: gastaria una vuelta de
        // radio para que el nodo conteste "0 aplicados".
        if (!req.has("settings") && !req.has("site") &&
            !req.has("cams") && !req.has("prov") && !req.has("mesh") && !req.has("datos")
        ) {
            return SetResult(false, emptyList(), emptyList(), false, false, emptyMap())
        }
        return SetResult.from(rpcAllowingNotOk(req))
    }

    suspend fun act(action: String, extras: JSONObject? = null): JSONObject {
        val req = JSONObject().put("op", "act").put("action", action)
        extras?.let { e -> for (k in e.keys()) req.put(k, e.get(k)) }
        return rpc(req)
    }

    suspend fun neighbors(): List<Neighbor> =
        Neighbor.listFrom(act("neighbors").optJSONArray("neighbors"))

    // --- fontaneria ------------------------------------------------------

    private suspend fun rpc(req: JSONObject): JSONObject =
        mutex.withLock { rpcLocked(req) }

    /** Igual, pero `ok:false` no es excepcion: el `set` parcial lo necesita. */
    private suspend fun rpcAllowingNotOk(req: JSONObject): JSONObject =
        mutex.withLock { rpcLocked(req, throwOnNotOk = false) }

    private suspend fun helloLocked(): Hello = Hello.from(sendOnce(JSONObject().put("op", "hello")))

    /**
     * Una peticion y su respuesta, sin interpretar el resultado.
     *
     * Separado de rpcLocked porque la reautenticacion necesita mandar hello y
     * auth SIN volver a coger el mutex: el Mutex de kotlinx no es reentrante y
     * pedirlo dos veces desde la misma corrutina bloquea la app para siempre.
     */
    private suspend fun sendOnce(req: JSONObject): JSONObject {
        val rid = ridSeq.incrementAndGet()
        req.put("rid", rid)

        val raw = transport.request(req.toString())
        val res = try {
            JSONObject(raw)
        } catch (_: org.json.JSONException) {
            throw NodeError("badjson", "respuesta ilegible del nodo")
        }

        // Una respuesta con otro rid es de una peticion anterior que llego
        // tarde. Con el mutex no deberia pasar, pero si pasa es mejor gritar
        // que ensenar en pantalla el estado de otra cosa.
        val gotRid = res.optInt("rid", rid)
        if (gotRid != rid) {
            throw NodeError("busy", "respuesta descolocada (rid $gotRid, esperaba $rid)")
        }
        return res
    }

    /** Rehace hello + auth con el lock ya en la mano. Lanza si no cuadra. */
    private suspend fun reauthLocked() {
        val h = helloLocked()
        if (h.challenge.size != 8) {
            throw NodeError("badjson", "reto de ${h.challenge.size} bytes al renovar")
        }
        val key = configKey ?: throw NodeError("auth", "sin clave para renovar la sesión")
        val proof = Cmac.authProof(key, h.challenge)
        val res = sendOnce(JSONObject().put("op", "auth").put("proof", Hex.encode(proof)))
        if (!res.optBoolean("ok", false)) {
            throw NodeError(
                res.optString("err", "auth"),
                "la sesión con el nodo caducó y no se pudo renovar",
            )
        }
        hello = h
        transport.session = res.optString("session", "").ifEmpty { null }
        authenticated = true
    }

    private suspend fun rpcLocked(
        req: JSONObject,
        throwOnNotOk: Boolean = true,
    ): JSONObject {
        var res = sendOnce(req)

        // Reautenticacion transparente.
        //
        // El nodo puede dar por caducada la sesion con el enlace vivo, y una
        // puesta en marcha completa (promediar GPS junto al poste, calibrar
        // cuatro camaras) pasa de largo cualquier ttl razonable. Sin esto, la
        // app abortaba la escritura en curso y mostraba "el codigo de
        // emparejamiento no es el de este nodo", que manda al tecnico a
        // reteclear 32 caracteres para arreglar algo que no estaba roto.
        //
        // Se mira el campo `err` y no la excepcion, porque `set` viaja con
        // throwOnNotOk=false: si solo se reintentara al capturar el NodeError,
        // la escritura de posicion o calibracion se perderia igual.
        //
        // Reenviar la misma peticion es seguro: el nodo valida la sesion antes
        // de ejecutar nada, asi que la primera no aplico ni disparo nada.
        val op = req.optString("op", "")
        val expired = !res.optBoolean("ok", false) &&
            res.optString("err", "") == "auth" &&
            authenticated &&
            op != "hello" && op != "auth"

        if (expired) {
            // Un solo reintento. Si el auth nuevo falla se propaga tal cual:
            // insistir acabaria disparando el freno antifuerza-bruta del nodo
            // (cinco fallos, 300 s bloqueado).
            reauthLocked()
            res = sendOnce(req)
        }

        if (throwOnNotOk && !res.optBoolean("ok", false)) {
            throw NodeError(
                res.optString("err", "desconocido"),
                res.optString("detail", ""),
            )
        }
        return res
    }
}
