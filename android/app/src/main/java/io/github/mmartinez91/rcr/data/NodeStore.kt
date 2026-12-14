package io.github.mmartinez91.rcr.data

import android.content.Context
import io.github.mmartinez91.rcr.core.Neighbor
import io.github.mmartinez91.rcr.core.NetworkProfile
import io.github.mmartinez91.rcr.core.Role
import org.json.JSONArray
import org.json.JSONObject

/** Última observación directa que un nodo hizo de uno de sus vecinos. */
data class SavedNeighbor(
    val nodeId: Int,
    /** Nivel con el que el nodo propietario de la ficha oye a [nodeId]. */
    val rssiDbm: Int,
    /** El vecino también confirmó que oye al propietario de la ficha. */
    val hearsMe: Boolean,
    val reverseDbm: Int = 0,
    val heard: Int = 0,
    val bestDbm: Int = 0,
    val worstDbm: Int = 0,
    /** Momento real del último paquete, descontando `ageS` al leer la tabla. */
    val observedAt: Long,
    val aliveAtRead: Boolean = true,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("nodeId", nodeId)
        .put("rssiDbm", rssiDbm)
        .put("hearsMe", hearsMe)
        .put("reverseDbm", reverseDbm)
        .put("heard", heard)
        .put("bestDbm", bestDbm)
        .put("worstDbm", worstDbm)
        .put("observedAt", observedAt)
        .put("aliveAtRead", aliveAtRead)

    companion object {
        fun from(o: JSONObject) = SavedNeighbor(
            nodeId = o.optInt("nodeId"),
            rssiDbm = o.optInt("rssiDbm"),
            hearsMe = o.optBoolean("hearsMe"),
            reverseDbm = o.optInt("reverseDbm"),
            heard = o.optInt("heard"),
            bestDbm = o.optInt("bestDbm"),
            worstDbm = o.optInt("worstDbm"),
            observedAt = o.optLong("observedAt"),
            aliveAtRead = if (o.has("aliveAtRead")) o.optBoolean("aliveAtRead") else true,
        )
    }
}

/**
 * Nodo que el tecnico ya ha emparejado. La clave de configuracion NO esta
 * aqui: vive cifrada en el SecretBox, indexada por nodeId.
 *
 * Se indexa por nodeId y no por MAC porque la clave se deriva del nodeId
 * (docs/config-link.md, seccion 4.2). Consecuencia practica que conviene
 * tener presente: cambiar el nodeId de un nodo invalida su emparejamiento y
 * hay que teclear el codigo nuevo.
 */
data class SavedNode(
    val nodeId: Int,
    val label: String,
    val role: Int,
    /** Ultima MAC por la que se le vio por BLE. */
    val bleAddress: String? = null,
    /** Ultimo host o IP por el que contesto por WiFi. */
    val host: String? = null,
    val pairedAt: Long = System.currentTimeMillis(),
    val lastSeenAt: Long = 0,
    /**
     * Ultima posicion LEIDA de este nodo, no la que deberia tener.
     *
     * Se guarda para que el mapa exista sin cobertura. La posicion de verdad
     * vive en el nodo (docs/config-link.md 8), y la plataforma tiene su propia
     * copia con la que proyecta los fuegos; esta es una TERCERA copia, y por
     * eso lleva fecha: un croquis dibujado con coordenadas de hace tres meses,
     * sin decir que son de hace tres meses, es peor que no tener croquis.
     */
    val lat: Double = 0.0,
    val lon: Double = 0.0,
    val towerM: Double = 0.0,
    /** Cuando se leyo esa posicion del nodo. 0 = nunca. */
    val positionAt: Long = 0,
    /** Última tabla de vecinos leída de este nodo. */
    val neighbors: List<SavedNeighbor> = emptyList(),
) {
    val roleEnum: Role get() = Role.of(role)

    /** true si hay coordenadas que dibujar. */
    val hasPosition: Boolean get() = positionAt > 0 && (lat != 0.0 || lon != 0.0)

    val title: String
        get() = if (label.isNotEmpty()) label else "${roleEnum.short}-$nodeId"

    fun toJson(): JSONObject = JSONObject()
        .put("nodeId", nodeId)
        .put("label", label)
        .put("role", role)
        .put("bleAddress", bleAddress ?: JSONObject.NULL)
        .put("host", host ?: JSONObject.NULL)
        .put("pairedAt", pairedAt)
        .put("lastSeenAt", lastSeenAt)
        .put("lat", lat)
        .put("lon", lon)
        .put("towerM", towerM)
        .put("positionAt", positionAt)
        .put("neighbors", JSONArray().apply { neighbors.forEach { put(it.toJson()) } })

    companion object {
        fun from(o: JSONObject) = SavedNode(
            nodeId = o.optInt("nodeId"),
            label = o.optString("label", ""),
            role = o.optInt("role"),
            bleAddress = o.optString("bleAddress", "").ifEmpty { null },
            host = o.optString("host", "").ifEmpty { null },
            pairedAt = o.optLong("pairedAt"),
            lastSeenAt = o.optLong("lastSeenAt"),
            lat = o.optDouble("lat", 0.0),
            lon = o.optDouble("lon", 0.0),
            towerM = o.optDouble("towerM", 0.0),
            positionAt = o.optLong("positionAt"),
            neighbors = o.optJSONArray("neighbors")?.let { arr ->
                (0 until arr.length()).mapNotNull { i ->
                    arr.optJSONObject(i)?.let(SavedNeighbor::from)
                }
            }.orEmpty(),
        )
    }
}

/**
 * Un cambio aplicado en el nodo que la plataforma todavia no conoce.
 *
 * Existe porque el dato tiene dos destinos y solo uno esta disponible en el
 * monte. El nodo se escribe alli mismo por BLE; la plataforma necesita
 * cobertura de datos. Sin esta cola, el tecnico baja del monte, se le olvida,
 * y la plataforma sigue calculando la posicion del fuego con las coordenadas
 * viejas sin que nada lo delate.
 */
data class PendingChange(
    val id: Long,
    val nodeId: Int,
    /** "site" o "cam" */
    val kind: String,
    /** 1..4 si kind es "cam" */
    val camId: Int = 0,
    val payload: JSONObject,
    val createdAt: Long = System.currentTimeMillis(),
    val lastError: String = "",
) {
    val describe: String
        get() = if (kind == "cam") "nodo $nodeId, cámara $camId" else "nodo $nodeId, posición"

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("nodeId", nodeId)
        .put("kind", kind)
        .put("camId", camId)
        .put("payload", payload)
        .put("createdAt", createdAt)
        .put("lastError", lastError)

    companion object {
        fun from(o: JSONObject) = PendingChange(
            id = o.optLong("id"),
            nodeId = o.optInt("nodeId"),
            kind = o.optString("kind", "site"),
            camId = o.optInt("camId"),
            payload = o.optJSONObject("payload") ?: JSONObject(),
            createdAt = o.optLong("createdAt"),
            lastError = o.optString("lastError", ""),
        )
    }
}

/**
 * Todo el estado persistente de la app. SharedPreferences con JSON: son cuatro
 * listas cortas y una configuracion, no hace falta una base de datos.
 */
class NodeStore(context: Context) {

    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val secrets = SecretBox(context)

    // --- nodos emparejados ------------------------------------------------

    fun nodes(): List<SavedNode> = readArray(KEY_NODES).map { SavedNode.from(it) }
        .sortedBy { it.nodeId }

    fun node(nodeId: Int): SavedNode? = nodes().firstOrNull { it.nodeId == nodeId }

    fun configKey(nodeId: Int): ByteArray? = secrets.get(SecretBox.nodeKeyName(nodeId))

    fun isPaired(nodeId: Int): Boolean = secrets.has(SecretBox.nodeKeyName(nodeId))

    /** El llavero del movil no responde: no se puede emparejar ni leer nada. */
    val keystoreUnavailable: Boolean get() = secrets.keystoreUnavailable

    /**
     * Empareja: guarda la ficha del nodo y su clave de configuracion.
     * Devuelve false si el llavero no acepto la clave, y en ese caso NO deja
     * el nodo en la lista: un nodo listado sin clave no conecta nunca y no hay
     * forma de entender por que.
     */
    fun pair(node: SavedNode, configKey: ByteArray): Boolean {
        require(configKey.size == 16) { "la clave de configuración son 16 bytes" }
        if (!secrets.put(SecretBox.nodeKeyName(node.nodeId), configKey)) return false
        upsert(node)
        return true
    }

    fun upsert(node: SavedNode) {
        val list = nodes().filter { it.nodeId != node.nodeId } + node
        writeArray(KEY_NODES, list.map { it.toJson() })
    }

    /** Recuerda por donde contesto la ultima vez, para reconectar sin buscar. */
    fun noteReached(nodeId: Int, bleAddress: String?, host: String?) {
        val existing = node(nodeId) ?: return
        upsert(
            existing.copy(
                bleAddress = bleAddress ?: existing.bleAddress,
                host = host ?: existing.host,
                lastSeenAt = System.currentTimeMillis(),
            )
        )
    }

    /**
     * Apunta la posicion que acaba de leerse de un nodo.
     *
     * Sin coordenadas NO borra las que hubiera: un nodo al que todavia no se
     * le ha puesto la posicion no debe hacer desaparecer del croquis la que
     * se leyo la semana pasada de otro nodo con su mismo ID... y sobre todo,
     * un `site` que llega vacio por un error de lectura no debe borrar el
     * unico registro que tiene el movil.
     */
    fun notePosition(nodeId: Int, lat: Double, lon: Double, towerM: Double) {
        if (lat == 0.0 && lon == 0.0) return
        val existing = node(nodeId) ?: return
        upsert(
            existing.copy(
                lat = lat,
                lon = lon,
                towerM = towerM,
                positionAt = System.currentTimeMillis(),
            )
        )
    }

    /**
     * Conserva la topología real para el mapa sin conexión.
     *
     * `ageS` pertenece al instante en que el vecino fue oído, no al de la
     * consulta. Descontarlo evita presentar mañana como reciente un paquete
     * que ya llevaba media hora en la tabla cuando se leyó.
     */
    fun noteNeighbors(nodeId: Int, neighbors: List<Neighbor>) {
        val existing = node(nodeId) ?: return
        val now = System.currentTimeMillis()
        val saved = neighbors
            .filter { it.id > 0 && it.id != nodeId }
            .distinctBy { it.id }
            .map { n ->
                SavedNeighbor(
                    nodeId = n.id,
                    rssiDbm = n.rssiDbm,
                    hearsMe = n.hearsMe,
                    reverseDbm = n.reverseDbm,
                    heard = n.heard,
                    bestDbm = n.bestDbm,
                    worstDbm = n.worstDbm,
                    observedAt = (now - n.ageS.coerceAtLeast(0).toLong() * 1000L)
                        .coerceAtMost(now),
                    aliveAtRead = n.alive,
                )
            }
        upsert(existing.copy(neighbors = saved))
    }

    fun forget(nodeId: Int) {
        secrets.remove(SecretBox.nodeKeyName(nodeId))
        writeArray(KEY_NODES, nodes().filter { it.nodeId != nodeId }.map { it.toJson() })
        // Los pendientes de un nodo olvidado no se borran: el cambio ya se
        // aplico en el hierro y la plataforma sigue necesitando saberlo.
    }

    // --- cola de pendientes ----------------------------------------------

    fun pending(): List<PendingChange> =
        readArray(KEY_PENDING).map { PendingChange.from(it) }.sortedBy { it.createdAt }

    fun pendingCount(): Int = pending().size

    /**
     * Encola, sustituyendo lo anterior del mismo destino. Si el tecnico
     * corrige la posicion tres veces antes de tener cobertura, solo hay que
     * subir la ultima: la plataforma no gana nada con el historial de dedos.
     */
    fun enqueue(change: PendingChange) {
        val rest = pending().filterNot {
            it.nodeId == change.nodeId && it.kind == change.kind && it.camId == change.camId
        }
        writeArray(KEY_PENDING, (rest + change).map { it.toJson() })
    }

    fun nextPendingId(): Long {
        val next = prefs.getLong(KEY_SEQ, 1)
        prefs.edit().putLong(KEY_SEQ, next + 1).apply()
        return next
    }

    fun dequeue(id: Long) {
        writeArray(KEY_PENDING, pending().filter { it.id != id }.map { it.toJson() })
    }

    fun markPendingError(id: Long, error: String) {
        writeArray(
            KEY_PENDING,
            pending().map { if (it.id == id) it.copy(lastError = error) else it }
                .map { it.toJson() }
        )
    }

    fun clearPending() = writeArray(KEY_PENDING, emptyList())

    // --- plataforma -------------------------------------------------------

    var platformUser: String
        get() = prefs.getString(KEY_PLATFORM_USER, "") ?: ""
        set(v) = prefs.edit().putString(KEY_PLATFORM_USER, v.trim()).apply()

    var platformToken: String?
        get() = secrets.getString(SecretBox.PLATFORM_TOKEN)
        set(v) {
            if (v == null) {
                secrets.remove(SecretBox.PLATFORM_TOKEN)
            } else {
                secrets.putString(SecretBox.PLATFORM_TOKEN, v)
            }
        }

    /**
     * Cliente (tenant) al que esta atada la sesion actual.
     *
     * Se guarda porque el token lo lleva DENTRO: un token emitido para el
     * cliente A no sirve para leer nada del cliente B, ni siquiera con el rol
     * correcto. Sin recordar cual es, la app no puede decir "estas viendo
     * Ayuntamiento de X" y el tecnico puede subir la posicion de un poste al
     * inventario del cliente equivocado.
     */
    var platformTenant: String
        get() = prefs.getString(KEY_TENANT, "") ?: ""
        set(v) = prefs.edit().putString(KEY_TENANT, v).apply()

    var platformTenantName: String
        get() = prefs.getString(KEY_TENANT_NAME, "") ?: ""
        set(v) = prefs.edit().putString(KEY_TENANT_NAME, v).apply()

    /** Rol en ESE cliente: owner, admin, operator, installer o viewer. */
    var platformRole: String
        get() = prefs.getString(KEY_ROLE, "") ?: ""
        set(v) = prefs.edit().putString(KEY_ROLE, v).apply()

    /** true para el personal de RCR: super-admin sobre todos los clientes. */
    var platformStaff: Boolean
        get() = prefs.getBoolean(KEY_STAFF, false)
        set(v) = prefs.edit().putBoolean(KEY_STAFF, v).apply()

    // --- preferencias de uso ---------------------------------------------

    /** Ultimo host teclado a mano, para no volver a escribirlo. */
    var lastManualHost: String
        get() = prefs.getString(KEY_LAST_HOST, "192.168.4.1") ?: "192.168.4.1"
        set(v) = prefs.edit().putString(KEY_LAST_HOST, v.trim()).apply()

    // --- redes de malla ---------------------------------------------------
    //
    // Una red se crea UNA VEZ y se vuelca en todas las placas que hagan falta.
    // La frase de paso se guarda cifrada en el llavero del sistema, y eso es
    // un cambio deliberado respecto a la regla 1 de docs/config-link.md 9.2,
    // que decia que no se guardara nunca.
    //
    // POR QUE SE CAMBIO: sin guardarla hay que teclearla una vez por placa, y
    // dos frases que difieren en un caracter dan dos claves distintas. El
    // sintoma de eso no es un error: las placas arrancan, transmiten y no se
    // oyen entre si, porque el MIC de las tramas ajenas no les cuadra. Seis
    // nodos encendidos y ninguna alarma que llega. Se cambia el riesgo de
    // "alguien con el movil desbloqueado en la mano" por la eliminacion de una
    // clase entera de fallo silencioso en campo.

    fun networks(): List<NetworkProfile> =
        readArray(KEY_NETWORKS).map { NetworkProfile.from(it) }
            .sortedByDescending { it.createdAt }

    fun network(id: String): NetworkProfile? = networks().firstOrNull { it.id == id }

    /**
     * Guarda una red y su frase de paso.
     *
     * Devuelve false si el llavero no acepto el secreto: entonces la red NO se
     * guarda. Media red guardada (perfil si, frase no) seria peor que ninguna,
     * porque la app ofreceria desplegarla y fallaria en el momento del alta,
     * delante del poste.
     */
    fun saveNetwork(profile: NetworkProfile, passphrase: String): Boolean {
        if (!secrets.putString(SecretBox.netPassName(profile.id), passphrase)) {
            return false
        }
        upsertNetwork(profile)
        return true
    }

    /** Actualiza el perfil sin tocar la frase (IDs usados, escrow, tenant). */
    fun upsertNetwork(profile: NetworkProfile) {
        val rest = networks().filter { it.id != profile.id }
        writeArray(KEY_NETWORKS, (rest + profile).map { it.toJson() })
    }

    /** La frase de paso, o null si el llavero la perdio. */
    fun passphrase(id: String): String? =
        secrets.getString(SecretBox.netPassName(id))

    /** true si la red se puede desplegar ahora mismo, sin preguntar nada. */
    fun canDeploy(id: String): Boolean = !passphrase(id).isNullOrEmpty()

    fun forgetNetwork(id: String) {
        secrets.remove(SecretBox.netPassName(id))
        writeArray(KEY_NETWORKS, networks().filter { it.id != id }.map { it.toJson() })
    }

    /** Red seleccionada para desplegar. Se recuerda entre arranques. */
    var activeNetwork: String
        get() = prefs.getString(KEY_ACTIVE_NET, "") ?: ""
        set(v) = prefs.edit().putString(KEY_ACTIVE_NET, v).apply()

    // --- fontaneria -------------------------------------------------------

    private fun readArray(key: String): List<JSONObject> {
        val raw = prefs.getString(key, null) ?: return emptyList()
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
        } catch (_: org.json.JSONException) {
            emptyList()
        }
    }

    private fun writeArray(key: String, items: List<JSONObject>) {
        val arr = JSONArray()
        items.forEach { arr.put(it) }
        prefs.edit().putString(key, arr.toString()).apply()
    }

    companion object {
        private const val PREFS = "rcr_store"
        private const val KEY_NODES = "nodes"
        private const val KEY_PENDING = "pending"
        private const val KEY_SEQ = "pendingSeq"
        private const val KEY_PLATFORM_USER = "platformUser"
        private const val KEY_LAST_HOST = "lastHost"
        private const val KEY_NETWORKS = "networks"
        private const val KEY_ACTIVE_NET = "activeNetwork"
        private const val KEY_TENANT = "platformTenant"
        private const val KEY_TENANT_NAME = "platformTenantName"
        private const val KEY_ROLE = "platformRole"
        private const val KEY_STAFF = "platformStaff"
    }
}
