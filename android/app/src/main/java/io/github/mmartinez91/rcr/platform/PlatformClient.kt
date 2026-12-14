package io.github.mmartinez91.rcr.platform

import io.github.mmartinez91.rcr.data.NodeStore
import io.github.mmartinez91.rcr.data.PendingChange
import io.github.mmartinez91.rcr.data.SecretBox
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.time.Instant
import java.util.concurrent.TimeUnit

/**
 * Cliente de la plataforma web (platform/). Solo hace lo que la app necesita:
 * entrar, y subir la posicion y la calibracion que se acaban de escribir en
 * un nodo.
 *
 * Usa `Authorization: Bearer`. El panel web sigue con su cookie httpOnly, que
 * es lo correcto para un navegador; en una app nativa una cookie de sesion es
 * mas incomoda de manejar y no aporta nada.
 */
class PlatformClient(private val store: NodeStore) {

    private val client = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    class PlatformError(message: String, val status: Int = 0) : IOException(message)

    // --- sesion -----------------------------------------------------------

    /**
     * Lo que puede pasar al entrar.
     *
     * Que "entrar" tenga DOS resultados posibles no es un adorno: un usuario
     * con varios clientes, y todo el personal de RCR, recibe del
     * servidor una lista en lugar de un token. Modelarlo como excepcion
     * llevaria a tratar el caso normal del super-admin como un error.
     */
    sealed interface LoginResult {
        data class Ready(val session: PlatformSession) : LoginResult
        data class NeedsTenant(
            val email: String,
            val staff: Boolean,
            val tenants: List<TenantChoice>,
        ) : LoginResult
    }

    /**
     * Entra. La contrasena se guarda cifrada para poder renovar la sesion sin
     * volver a preguntarla: el token dura 12 h y el tecnico puede pasar el dia
     * entero en el monte, subiendo lo pendiente al volver a tener cobertura.
     * Si no interesa, "Salir" la borra.
     *
     * @param tenant cliente elegido. Obligatorio en la segunda vuelta, cuando
     *   la primera devolvio [LoginResult.NeedsTenant].
     */
    suspend fun login(
        user: String,
        password: String,
        tenant: String = "",
    ): LoginResult = withContext(Dispatchers.IO) {
        val url = requireUrl()
        // La API SaaS identifica a la persona por correo. La versión antigua
        // aceptaba "username", pero el servidor actual valida explícitamente
        // { email, password }.
        val body = JSONObject().put("email", user.trim()).put("password", password)
        if (tenant.isNotEmpty()) body.put("tenant", tenant)
        val res = post("$url/api/auth/login", body, auth = false)

        if (res.optBoolean("needsTenant")) {
            // Aqui NO se guarda nada: no hay token todavia. La contrasena se
            // queda en memoria de quien llama para la segunda vuelta.
            return@withContext LoginResult.NeedsTenant(
                email = res.optString("email", user),
                staff = res.optBoolean("staff"),
                tenants = res.optJSONArray("tenants").let { arr ->
                    (0 until (arr?.length() ?: 0)).mapNotNull { i ->
                        arr?.optJSONObject(i)?.let {
                            TenantChoice(
                                slug = it.optString("slug"),
                                name = it.optString("name"),
                                role = PlatformRole.of(it.optString("role")),
                            )
                        }
                    }
                },
            )
        }

        val token = res.optString("token", "")
        if (token.isEmpty()) {
            // La plataforma tambien deja la cookie; si no devuelve token es que
            // corre una version anterior al soporte de app.
            throw PlatformError(
                "La plataforma no devolvio token: actualiza platform/server/auth.js"
            )
        }
        store.platformToken = token
        store.platformUser = user
        store.secrets.putString(SecretBox.PLATFORM_PASSWORD, password)
        LoginResult.Ready(guardaSesion(res))
    }

    /**
     * Cambia de cliente sin volver a teclear la contrasena.
     *
     * Emite OTRO token, y eso es lo que se quiere: el anterior seguia atado al
     * cliente anterior. Si se reutilizara, la app leeria el inventario de A
     * creyendo estar en B.
     */
    suspend fun switchTenant(slug: String): PlatformSession {
        val res = post("${requireUrl()}/api/auth/switch", JSONObject().put("tenant", slug))
        val token = res.optString("token", "")
        if (token.isEmpty()) throw PlatformError("la plataforma no devolvio token")
        store.platformToken = token
        return guardaSesion(res)
    }

    private fun guardaSesion(res: JSONObject): PlatformSession {
        val t = res.optJSONObject("tenant")
        store.platformTenant = t?.optString("slug") ?: ""
        store.platformTenantName = t?.optString("name") ?: ""
        store.platformRole = res.optString("role", "")
        store.platformStaff = res.optBoolean("staff")
        return session!!
    }

    /** Invalida el token remoto y siempre limpia las credenciales locales. */
    suspend fun logout() {
        try {
            if (loggedIn) {
                post("${requireUrl()}/api/auth/logout", JSONObject())
            }
        } catch (_: IOException) {
            // Salir debe seguir funcionando sin cobertura. El servidor
            // revocará el token al caducar; el móvil lo olvida ahora.
        } finally {
            clearLocalSession()
        }
    }

    private fun clearLocalSession() {
        store.platformToken = null
        store.platformTenant = ""
        store.platformTenantName = ""
        store.platformRole = ""
        store.platformStaff = false
        store.secrets.remove(SecretBox.PLATFORM_PASSWORD)
    }

    val loggedIn: Boolean get() = store.platformToken != null

    /** La sesion actual, o null si no hay ninguna. */
    val session: PlatformSession?
        get() = if (!loggedIn) null else PlatformSession(
            email = store.platformUser,
            tenantSlug = store.platformTenant,
            tenantName = store.platformTenantName,
            role = PlatformRole.of(store.platformRole),
            staff = store.platformStaff,
        )

    val role: PlatformRole get() = PlatformRole.of(store.platformRole)

    private suspend fun relogin(): Boolean {
        val user = store.platformUser.ifEmpty { return false }
        val pass = store.secrets.getString(SecretBox.PLATFORM_PASSWORD) ?: return false
        return try {
            // Con el cliente que ya estaba: renovar la sesion no puede
            // cambiarte de cliente sin avisar.
            login(user, pass, store.platformTenant) is LoginResult.Ready
        } catch (e: IOException) {
            false
        }
    }

    // --- redes ------------------------------------------------------------

    /** Una red tal como la conoce la plataforma. */
    data class RemoteNetwork(
        val slug: String,
        val name: String,
        val nodeCount: Int = 0,
        val escrowed: Boolean = false,
    )

    data class RemoteNode(
        val id: Int,
        val name: String,
        val network: String,
        val site: String,
        val level: String,
        val lat: Double? = null,
        val lon: Double? = null,
        val role: String = "",
        /** Último mensaje que la plataforma recibió de este nodo. */
        val lastSeenAt: Long = 0,
        /** Cadencia a partir de la cual ya falta un refresco esperado. */
        val refreshAfterMs: Long = 300_000,
        /** Ausencia suficientemente larga para considerar el nodo caído. */
        val offlineAfterMs: Long = 900_000,
        val lifecycle: String = "active",
    )

    data class Inventory(
        val networks: List<RemoteNetwork>,
        val nodes: List<RemoteNode>,
    )

    suspend fun networks(): List<RemoteNetwork> {
        val res = get("${requireUrl()}/api/networks")
        val arr = res.optJSONArray("networks") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.map {
            RemoteNetwork(
                slug = it.optString("slug"),
                name = it.optString("name"),
                nodeCount = it.optInt("nodes", it.optInt("node_count", 0)),
            )
        }
    }

    /** Inventario operativo que usa el panel: redes y nodos del cliente. */
    suspend fun inventory(): Inventory {
        val networkList = networks()
        val res = get("${requireUrl()}/api/overview")
        val defaultOfflineMs = res.optLong("offlineAfterMs", 900_000L)
            .takeIf { it > 0 } ?: 900_000L
        val defaultRefreshMs = res.optLong("refreshAfterMs", defaultOfflineMs / 3L)
            .takeIf { it > 0 } ?: (defaultOfflineMs / 3L)
        val nodes = res.optJSONArray("nodes")?.let { arr ->
            (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let { n ->
                    val status = n.optJSONObject("status")
                    val offlineMs = status?.optLong("offline_after_ms", defaultOfflineMs)
                        ?.takeIf { it > 0 } ?: defaultOfflineMs
                    val refreshMs = status?.optLong("refresh_after_ms", defaultRefreshMs)
                        ?.takeIf { it > 0 } ?: defaultRefreshMs
                    // Un nodo que se mueve (collar) se pinta en su ultima posicion GPS
                    val gps = status?.optJSONObject("canales")?.let(::ultimaPosicion)
                    RemoteNode(
                        id = n.optInt("id"),
                        name = n.optString("name").ifEmpty { "Nodo ${n.optInt("id")}" },
                        network = n.optString("network"),
                        site = n.optString("site_name").ifEmpty { n.optString("site") },
                        level = n.optString("level", "unknown"),
                        lat = gps?.first ?: if (n.isNull("lat")) null else n.optDouble("lat"),
                        lon = gps?.second ?: if (n.isNull("lon")) null else n.optDouble("lon"),
                        role = n.optString("role"),
                        lastSeenAt = status?.optString("last_seen")
                            ?.takeIf { it.isNotEmpty() }
                            ?.let { value ->
                                runCatching { Instant.parse(value).toEpochMilli() }.getOrDefault(0L)
                            } ?: 0L,
                        refreshAfterMs = refreshMs.coerceAtMost(offlineMs),
                        offlineAfterMs = offlineMs,
                        lifecycle = n.optString("lifecycle", "active"),
                    )
                }
            }
        } ?: emptyList()
        return Inventory(networkList, nodes)
    }

    /**
     * Ultima posicion GPS entre los canales de un nodo (tipo POSITION del
     * contrato v3, docs/datos-genericos.md §1), o null. La plataforma la
     * guarda como {"valor": {"lat", "lon"}, "at": ISO}.
     */
    private fun ultimaPosicion(canales: JSONObject): Pair<Double, Double>? {
        var mejor: JSONObject? = null
        for (k in canales.keys()) {
            val c = canales.optJSONObject(k) ?: continue
            val v = c.optJSONObject("valor") ?: continue
            if (c.optString("tipo") != "POSITION" || !v.has("lat") || !v.has("lon")) continue
            if (mejor == null || c.optString("at") > mejor.optString("at")) mejor = c
        }
        return mejor?.optJSONObject("valor")?.let { it.optDouble("lat") to it.optDouble("lon") }
    }

    /**
     * Crea la red en la plataforma. Devuelve su slug.
     *
     * Se llama ANTES de tocar ninguna placa: si el inventario no acepta la red
     * (nombre repetido, cliente suspendido), es mejor saberlo con el movil en
     * la mano que con seis placas ya enroladas.
     */
    suspend fun createNetwork(slug: String, name: String): String {
        val res = post(
            "${requireUrl()}/api/networks",
            JSONObject().put("slug", slug).put("name", name)
                .put("kind", "rcr-mesh").put("protocolVersion", 3),
        )
        return res.optJSONObject("network")?.optString("slug") ?: slug
    }

    // --- custodia de la frase de paso -------------------------------------
    //
    // El modelo de las claves de recuperacion de BitLocker: la plataforma
    // guarda la frase para que un administrador pueda recuperarla. Ver
    // platform/server/escrow.js para lo que eso cuesta y lo que lo acota.

    /**
     * Si el servidor puede custodiar frases.
     *
     * Se pregunta ANTES de ofrecerlo. Sin esto, un servidor sin ESCROW_KEY
     * haria que la app dijera "copia guardada" cuando no se guardo nada, y eso
     * se descubriria el dia que alguien la necesita.
     */
    suspend fun escrowAvailable(): Boolean = try {
        get("${requireUrl()}/api/escrow/estado").optBoolean("disponible")
    } catch (e: IOException) {
        false
    }

    /** Sube la frase de paso de una red, cifrada por el servidor. */
    suspend fun escrowStore(
        networkSlug: String,
        netName: String,
        fingerprint: String,
        passphrase: String,
    ) {
        put(
            "${requireUrl()}/api/networks/$networkSlug/escrow",
            JSONObject()
                .put("passphrase", passphrase)
                .put("netName", netName)
                .put("netFingerprint", fingerprint)
                .put("source", "app"),
        )
    }

    data class EscrowedKey(
        val netName: String,
        val fingerprint: String,
        val passphrase: String,
        val warning: String,
    )

    /**
     * Recupera la frase de paso. Exige rol admin en el servidor.
     *
     * @param reason queda en el registro de accesos. No es burocracia: es lo
     *   que distingue "el tecnico nuevo necesitaba la red" de una consulta sin
     *   explicacion, el dia que alguien revise quien leyo que.
     */
    suspend fun escrowRead(networkSlug: String, reason: String): EscrowedKey {
        val url = "${requireUrl()}/api/networks/$networkSlug/escrow" +
            "?motivo=" + java.net.URLEncoder.encode(reason, "UTF-8")
        val res = get(url)
        return EscrowedKey(
            netName = res.optString("netName"),
            fingerprint = res.optString("netFingerprint"),
            passphrase = res.optString("passphrase"),
            warning = res.optString("aviso"),
        )
    }

    data class EscrowAccess(
        val whenIso: String,
        val action: String,
        val who: String,
        val role: String,
        val byProvider: Boolean,
        val reason: String,
    )

    /** Quien ha consultado la frase de esta red. */
    suspend fun escrowAccesses(networkSlug: String): List<EscrowAccess> {
        val res = get("${requireUrl()}/api/networks/$networkSlug/escrow/accesos")
        val arr = res.optJSONArray("accesos") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.map {
            EscrowAccess(
                whenIso = it.optString("ts"),
                action = it.optString("action"),
                who = it.optString("actor_email"),
                role = it.optString("actor_role"),
                byProvider = it.optBoolean("by_provider"),
                reason = it.optString("reason"),
            )
        }
    }

    // --- subidas ----------------------------------------------------------

    suspend fun pushSite(nodeId: Int, payload: JSONObject, network: String? = null) {
        put("${requireUrl()}/api/nodes/$nodeId${networkQuery(network)}", payload)
    }

    suspend fun pushCam(nodeId: Int, camId: Int, payload: JSONObject, network: String? = null) {
        put("${requireUrl()}/api/nodes/$nodeId/cameras/$camId${networkQuery(network)}", payload)
    }

    private fun networkQuery(network: String?): String =
        if (network.isNullOrEmpty()) "" else "?network=" + java.net.URLEncoder.encode(network, "UTF-8")

    /**
     * Red de la plataforma en la que esta dado de alta cada nodo. Con varias
     * redes en el cliente la plataforma exige saber cual (el nodo 1 puede
     * existir en las dos), y la cola no lo apunta: se averigua aqui por el
     * inventario. Un nodo que aparece en mas de una red queda sin resolver y
     * la subida falla con el motivo, en vez de escribir en la equivocada.
     */
    private suspend fun networksByNode(): Map<Int, String> {
        val nets = networks()
        if (nets.size <= 1) return emptyMap()
        return inventory().nodes.groupBy { it.id }
            .filterValues { it.map(RemoteNode::network).distinct().size == 1 }
            .mapValues { it.value.first().network }
    }

    data class SyncReport(val sent: Int, val failed: Int, val lastError: String = "") {
        val ok: Boolean get() = failed == 0
        val summary: String
            get() = when {
                sent == 0 && failed == 0 -> "nada pendiente"
                failed == 0 -> "$sent subido${if (sent == 1) "" else "s"}"
                sent == 0 -> "no se pudo subir nada: $lastError"
                else -> "$sent subidos, $failed fallidos: $lastError"
            }
    }

    /**
     * Vacia la cola de pendientes. Cada entrada se borra solo cuando la
     * plataforma la confirma; una que falla se queda con el motivo apuntado y
     * se reintenta en la siguiente pasada.
     */
    suspend fun syncPending(): SyncReport {
        var sent = 0
        var failed = 0
        var lastError = ""
        val pending = store.pending()
        val redes = if (pending.isEmpty()) emptyMap() else networksByNode()
        for (change in pending) {
            try {
                send(change, redes[change.nodeId])
                store.dequeue(change.id)
                sent++
            } catch (e: IOException) {
                failed++
                lastError = e.message ?: "error de red"
                store.markPendingError(change.id, lastError)
            }
        }
        return SyncReport(sent, failed, lastError)
    }

    private suspend fun send(change: PendingChange, network: String?) {
        if (change.kind == "cam") {
            pushCam(change.nodeId, change.camId, change.payload, network)
        } else {
            pushSite(change.nodeId, change.payload, network)
        }
    }

    // --- fontaneria -------------------------------------------------------

    enum class SettingsArea(val path: String) {
        LORAWAN("networks"), USERS("users"), ALARMS("alerting"),
    }

    enum class SettingsAction(val area: SettingsArea, val method: String, val path: String) {
        CREATE_NETWORK(SettingsArea.LORAWAN, "POST", "networks"),
        EDIT_NETWORK(SettingsArea.LORAWAN, "PATCH", "networks/%s"),
        ADD_USER(SettingsArea.USERS, "POST", "users"),
        USER_ROLE(SettingsArea.USERS, "PATCH", "users/%s/role"),
        REMOVE_USER(SettingsArea.USERS, "DELETE", "users/%s/role"),
        CREATE_CHANNEL(SettingsArea.ALARMS, "POST", "notification-channels"),
        ARCHIVE_CHANNEL(SettingsArea.ALARMS, "POST", "notification-channels/%s/archive"),
        // Envia un aviso de PRUEBA real por el canal y, si el transporte lo
        // acepta, la plataforma lo marca verificado (alerting.js).
        TEST_CHANNEL(SettingsArea.ALARMS, "POST", "notification-channels/%s/test"),
        CREATE_POLICY(SettingsArea.ALARMS, "POST", "alert-policies"),
        ARCHIVE_POLICY(SettingsArea.ALARMS, "POST", "alert-policies/%s/archive"),
    }

    suspend fun settings(area: SettingsArea): JSONObject {
        val result = get("${requireUrl()}/api/${area.path}")
        val collection = when (area) {
            SettingsArea.LORAWAN -> "networks"
            SettingsArea.USERS -> "users"
            SettingsArea.ALARMS -> "channels"
        }
        if (result.optJSONArray(collection) == null) {
            throw PlatformError("La plataforma devolvió una configuración no válida")
        }
        if (area == SettingsArea.LORAWAN || area == SettingsArea.ALARMS) {
            val sites = get("${requireUrl()}/api/sites").optJSONArray("sites")
                ?: throw PlatformError("La plataforma no devolvió los emplazamientos")
            result.put("sites", sites)
        }
        return result
    }

    suspend fun updateSettings(action: SettingsAction, id: String, body: JSONObject): JSONObject {
        if (role.rank < PlatformRole.ADMIN.rank) throw PlatformError("Hace falta un administrador del cliente", 403)
        val path = if (action.path.contains("%s")) {
            if (!id.matches(Regex("[a-zA-Z0-9-]+"))) throw PlatformError("Identificador inválido")
            action.path.replace("%s", id)
        } else action.path
        return call(action.method, "${requireUrl()}/api/$path", if (action.method == "DELETE") null else body, true)
    }

    private fun requireUrl(): String {
        return BASE_URL
    }

    private suspend fun post(url: String, body: JSONObject, auth: Boolean = true) =
        call("POST", url, body, auth)

    private suspend fun put(url: String, body: JSONObject) = call("PUT", url, body, true)

    private suspend fun get(url: String) = call("GET", url, null, true)

    private suspend fun call(
        method: String,
        url: String,
        body: JSONObject?,
        auth: Boolean,
        retriedAfterLogin: Boolean = false,
    ): JSONObject = withContext(Dispatchers.IO) {
        val builder = Request.Builder()
            .url(url)
            // Un GET con cuerpo lo rechazan proxies y algunos servidores, asi
            // que el cuerpo es nullable y no una cadena vacia.
            .method(method, body?.toString()?.toRequestBody(JSON_TYPE))
        if (auth) {
            val token = store.platformToken
                ?: throw PlatformError("sin sesión en la plataforma", 401)
            builder.header("Authorization", "Bearer $token")
        }

        val res = client.newCall(builder.build()).execute()
        val text = res.use { it.body?.string().orEmpty() }

        if (res.code == 401 && auth && !retriedAfterLogin) {
            // El token dura 12 h. Renovarlo en silencio y reintentar una vez
            // evita que "subir pendientes" falle solo porque el tecnico entro
            // en la plataforma ayer.
            if (relogin()) {
                return@withContext call(method, url, body, auth, retriedAfterLogin = true)
            }
        }

        val json = try {
            if (text.isEmpty()) JSONObject() else JSONObject(text)
        } catch (_: org.json.JSONException) {
            JSONObject()
        }

        if (!res.isSuccessful) {
            val why = json.optString("error", "").ifEmpty {
                when (res.code) {
                    401 -> "sesión caducada: vuelve a entrar"
                    403 -> "tu usuario no tiene permiso para esto: hace falta " +
                        "administrador del cliente"
                    404 -> "la plataforma no conoce eso"
                    503 -> "el servidor no tiene la custodia de claves configurada"
                    else -> "la plataforma respondio ${res.code}"
                }
            }
            throw PlatformError(why, res.code)
        }
        json
    }

    companion object {
        /** API oficial de RCR. No es una preferencia del usuario. */
        // Produccion en la release; la debug puede apuntar al banco local
        // (plataforma.url en local.properties, ver app/build.gradle.kts).
        val BASE_URL: String = io.github.mmartinez91.rcr.BuildConfig.PLATFORM_URL
        private val JSON_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
