package io.github.mmartinez91.rcr.core

import org.json.JSONArray
import org.json.JSONObject

/**
 * Modelos del enlace de configuracion. Espejo de docs/config-link.md.
 *
 * Se lee con org.json y no con una libreria de serializacion a proposito: el
 * protocolo es deliberadamente parcial (un `set` manda solo los campos que
 * cambian, un `get` devuelve solo los bloques pedidos), y eso encaja peor con
 * clases anotadas que con un objeto que se consulta campo a campo. Ademas
 * org.json viene en Android: cero dependencias, cero plugins.
 *
 * Regla en todo el fichero: si el nodo no manda un campo, se queda el valor
 * por defecto. Nunca se lanza excepcion por un campo ausente — un firmware
 * mas nuevo o mas viejo que la app no debe dejar la pantalla en blanco.
 */

const val PROTO_VERSION = 1

/** Bloques que se pueden pedir en `get`. */
object Block {
    const val STATUS = "status"
    const val SETTINGS = "settings"
    const val SITE = "site"
    const val CAMS = "cams"
    const val NET = "net"
    const val PROV = "prov"
    const val MESH = "mesh"

    // No entran en getAll(): el nodo no los incluye en "all" (con 16 canales
    // la respuesta no cabria) y solo los usa la pestana Datos.
    const val DATOS = "datos"
    const val LECTURAS = "lecturas"
}

enum class Role(val code: Int, val short: String, val label: String) {
    CAMERA(0, "CAM", "Cámara"),
    REPEATER(1, "REP", "Repetidor"),
    ROUTER(2, "RTR", "Router"),

    /**
     * Nodo sin inicializar. El firmware devuelve 255 y su roleName() dice
     * "S/I" (src/settings.cpp:321).
     *
     * Tiene que existir como valor propio porque `of()` caia antes a CAMERA
     * para cualquier codigo desconocido, y el firmware de fabrica devuelve 255
     * tanto en el anuncio BLE como en get:status. Un repetidor virgen se
     * pintaba "CAM" y, peor, se subia a la plataforma como role=0, es decir
     * "sensor". Un rol inventado en la base de datos de un sistema de
     * deteccion de incendios no se corrige mirando: hay que ir al poste.
     */
    UNSET(255, "S/I", "Sin inicializar");

    val usable: Boolean get() = this != UNSET

    companion object {
        /** UNSET y no CAMERA para lo desconocido: inventar un rol es peor. */
        fun of(code: Int): Role = entries.firstOrNull { it.code == code } ?: UNSET
    }
}

/** Origen de la posicion. La plataforma necesita saber de que se puede fiar. */
enum class FixSource(val code: Int, val label: String) {
    NONE(0, "sin posición"),
    MANUAL(1, "a mano"),
    PHONE_GPS(2, "GPS del móvil"),
    AVERAGED(3, "GPS promediado");

    companion object {
        fun of(code: Int): FixSource = entries.firstOrNull { it.code == code } ?: NONE
    }
}

data class Hello(
    val proto: Int,
    val id: Int,
    val role: Role,
    val name: String,
    val fw: String,
    val challenge: ByteArray,
    /**
     * false = placa SIN INICIALIZAR: no tiene red, ni rol, ni identidad.
     *
     * Es el unico dato del `hello` que decide a que pantalla va el tecnico.
     * Una placa virgen rechaza el `auth` con err "needsinit", asi que
     * intentarlo es perder una vuelta y ensenar un error donde no hay ninguno:
     * el estado virgen es un camino normal, no un fallo.
     */
    val initialized: Boolean = true,
    /** MAC del ESP32. Lo unico que identifica una placa antes de enrolarla. */
    val mac: String = "",
    /** Que le falta al nodo. "enroll" cuando esta sin inicializar. */
    val needs: String = "",
) {
    // data class con ByteArray: equals/hashCode generados comparan la
    // referencia del array, no su contenido. Se sobreescriben para que dos
    // Hello iguales lo sean de verdad.
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is Hello) return false
        return proto == other.proto && id == other.id && role == other.role &&
            name == other.name && fw == other.fw &&
            initialized == other.initialized && mac == other.mac &&
            needs == other.needs &&
            challenge.contentEquals(other.challenge)
    }

    override fun hashCode(): Int {
        var r = proto
        r = 31 * r + id
        r = 31 * r + role.hashCode()
        r = 31 * r + name.hashCode()
        r = 31 * r + fw.hashCode()
        r = 31 * r + initialized.hashCode()
        r = 31 * r + mac.hashCode()
        r = 31 * r + needs.hashCode()
        r = 31 * r + challenge.contentHashCode()
        return r
    }

    companion object {
        fun from(o: JSONObject) = Hello(
            proto = o.optInt("proto", 0),
            id = o.optInt("id", 0),
            role = Role.of(o.optInt("role", 0)),
            name = o.optString("name", ""),
            fw = o.optString("fw", "?"),
            challenge = Hex.decode(o.optString("chal", "")) ?: ByteArray(0),
            // Ausente en un firmware viejo -> se asume inicializado, que es el
            // comportamiento de antes.
            initialized = o.optBoolean("init", true),
            mac = o.optString("mac", ""),
            needs = o.optString("needs", ""),
        )
    }
}

data class Status(
    val id: Int = 0,
    val role: Role = Role.UNSET,
    val roleName: String = "",
    val name: String = "",
    val fw: String = "",
    val proto: Int = 0,
    val rcrVersion: Int = 0,
    val uptimeMin: Int = 0,
    val bootCount: Int = 0,
    val resetReason: Int = 0,
    val crashStreak: Int = 0,
    val safeMode: Boolean = false,
    val batteryPct: Int = 0,
    val batteryMv: Int = 0,
    val dutyPermille: Int = 0,
    val dutyRemainingS: Int = 0,
    val neighbors: Int = 0,
    val rxValid: Int = 0,
    val txCount: Int = 0,
    val lastRssiDbm: Int = 0,
    val alarmMask: Int = 0,
    val camRelayMask: Int = 0,
    val camOnlineMask: Int = 0,
    val queueDepth: Int = 0,
    val heapFreeKb: Int = 0,
    /**
     * Cámaras configuradas en este poste. -1 si el firmware no lo manda.
     *
     * Una cámara válida tiene 1..4; los otros roles devuelven 0.
     */
    val cameras: Int = -1,
    /**
     * Rol en texto, tal como lo da el firmware.
     */
    val netId: String = "",
    val netName: String = "",
) {
    /**
     * Placa sin bateria, alimentada por USB o fuente. El ADC de VBAT lee ~0 mV
     * y el porcentaje sale 0: pintarlo como "Bateria baja 0 %" en rojo ponia
     * toda la ficha en alarma por un nodo de banco enchufado. Por debajo de
     * 3000 mV un ESP32 no arranca desde una LiPo, asi que si contesta es que
     * come de otro sitio. Un firmware viejo sin batteryMv pero con porcentaje
     * sigue viendose como siempre.
     */
    val noBattery: Boolean get() = batteryPct == 0 && batteryMv < 3000

    companion object {
        fun from(o: JSONObject) = Status(
            id = o.optInt("id"),
            role = Role.of(o.optInt("role")),
            roleName = o.optString("roleName", ""),
            name = o.optString("name", ""),
            fw = o.optString("fw", ""),
            proto = o.optInt("proto"),
            rcrVersion = o.optInt("rcrVersion"),
            uptimeMin = o.optInt("uptimeMin"),
            bootCount = o.optInt("bootCount"),
            resetReason = o.optInt("resetReason"),
            crashStreak = o.optInt("crashStreak"),
            safeMode = o.optBoolean("safeMode"),
            batteryPct = o.optInt("batteryPct"),
            batteryMv = o.optInt("batteryMv"),
            dutyPermille = o.optInt("dutyPermille"),
            dutyRemainingS = o.optInt("dutyRemainingS"),
            neighbors = o.optInt("neighbors"),
            rxValid = o.optInt("rxValid"),
            txCount = o.optInt("txCount"),
            lastRssiDbm = o.optInt("lastRssiDbm"),
            alarmMask = o.optInt("alarmMask"),
            camRelayMask = o.optInt("camRelayMask"),
            camOnlineMask = o.optInt("camOnlineMask"),
            queueDepth = o.optInt("queueDepth"),
            heapFreeKb = o.optInt("heapFreeKb"),
            cameras = if (o.has("cameras")) o.optInt("cameras") else -1,
            netId = o.optString("netId", ""),
            netName = o.optString("netName", ""),
        )
    }
}

data class NodeSettings(
    val nodeId: Int = 0,
    val name: String = "",
    val wifiMode: Int = 1,
    val ssid: String = "",
    val helloMs: Int = 30000,
    val telemMs: Int = 300000,
    val txPowerDbm: Int = 22,
    val lbt: Boolean = false,
    val rotateMs: Int = 0,
    val contrast: Int = 2,
    val gestShortMs: Int = 600,
    val ttl: Int = 4,
    val bleOn: Boolean = true,
    /** Umbral de la pulsacion de emparejamiento del boton del nodo. */
    val gestPairMs: Int = 2500,
    /**
     * Rol del nodo. Con firmware unificado es configuracion, no compilacion:
     * se flashea el mismo binario a los seis nodos y se decide aqui que es
     * cada uno. -1 = este firmware no lo expone.
     */
    val role: Int = -1,
    /** Camaras conectadas a este poste, 0..4. -1 = no lo expone. */
    val cameras: Int = -1,
) {
    companion object {
        /** Conjuntos cerrados: los mismos que giran en el menu del OLED. */
        val HELLO_OPTIONS = listOf(15000, 30000, 60000)
        val TELEM_OPTIONS = listOf(60000, 300000, 900000)
        val POWER_OPTIONS = listOf(17, 20, 22)
        val ROTATE_OPTIONS = listOf(0, 4000, 8000)
        val GESTURE_OPTIONS = listOf(400, 600, 900)
        val PAIR_GESTURE_OPTIONS = listOf(1500, 2500, 4000)
        val ROLE_OPTIONS = listOf(0, 1, 2)
        val CAMERA_OPTIONS = listOf(0, 1, 2, 3, 4)
        val TTL_OPTIONS = listOf(2, 3, 4, 5)
        val WIFI_LABELS = listOf("apagado", "cliente", "AP propio")

        fun from(o: JSONObject) = NodeSettings(
            nodeId = o.optInt("nodeId"),
            name = o.optString("name", ""),
            wifiMode = o.optInt("wifiMode", 1),
            ssid = o.optString("ssid", ""),
            helloMs = o.optInt("helloMs", 30000),
            telemMs = o.optInt("telemMs", 300000),
            txPowerDbm = o.optInt("txPowerDbm", 22),
            lbt = o.optBoolean("lbt"),
            rotateMs = o.optInt("rotateMs"),
            contrast = o.optInt("contrast", 2),
            gestShortMs = o.optInt("gestShortMs", 600),
            ttl = o.optInt("ttl", 4),
            bleOn = o.optBoolean("bleOn", true),
            gestPairMs = o.optInt("gestPairMs", 2500),
            role = if (o.has("role")) o.optInt("role") else -1,
            cameras = if (o.has("cameras")) o.optInt("cameras") else -1,
        )
    }
}

data class Site(
    val lat: Double = 0.0,
    val lon: Double = 0.0,
    val altM: Int = 0,
    val towerM: Double = 10.0,
    val fixSource: FixSource = FixSource.NONE,
    val hAccM: Int = 0,
    val setAtEpoch: Long = 0,
    val name: String = "",
    val notes: String = "",
) {
    /** (0,0) significa "sin posicion", no un punto en el golfo de Guinea. */
    val hasFix: Boolean get() = lat != 0.0 || lon != 0.0

    companion object {
        fun from(o: JSONObject) = Site(
            lat = o.optDouble("lat", 0.0).takeIf { !it.isNaN() } ?: 0.0,
            lon = o.optDouble("lon", 0.0).takeIf { !it.isNaN() } ?: 0.0,
            altM = o.optInt("altM"),
            towerM = o.optDouble("towerM", 10.0).takeIf { !it.isNaN() } ?: 10.0,
            fixSource = FixSource.of(o.optInt("fixSource")),
            hAccM = o.optInt("hAccM"),
            setAtEpoch = o.optLong("setAtEpoch"),
            name = o.optString("name", ""),
            notes = o.optString("notes", ""),
        )
    }
}

data class CamCalib(
    val id: Int,
    val label: String = "",
    val azimuthDeg: Double = 0.0,
    val tiltDeg: Double = 4.0,
    val fovHDeg: Double = 45.0,
    val fovVDeg: Double = 37.0,
    val resX: Int = 640,
    val resY: Int = 512,
    val calibVersion: Int = 1,
    val calibratedAt: Long = 0,
) {
    companion object {
        fun from(o: JSONObject) = CamCalib(
            id = o.optInt("id", 1),
            label = o.optString("label", ""),
            azimuthDeg = o.optDouble("azimuthDeg", 0.0).takeIf { !it.isNaN() } ?: 0.0,
            tiltDeg = o.optDouble("tiltDeg", 4.0).takeIf { !it.isNaN() } ?: 4.0,
            fovHDeg = o.optDouble("fovHDeg", 45.0).takeIf { !it.isNaN() } ?: 45.0,
            fovVDeg = o.optDouble("fovVDeg", 37.0).takeIf { !it.isNaN() } ?: 37.0,
            resX = o.optInt("resX", 640),
            resY = o.optInt("resY", 512),
            calibVersion = o.optInt("calibVersion", 1),
            calibratedAt = o.optLong("calibratedAt"),
        )

        fun listFrom(arr: JSONArray?): List<CamCalib> {
            if (arr == null) return emptyList()
            return (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let { from(it) }
            }
        }
    }
}

data class NetInfo(
    val wifiMode: Int = 0,
    val staConnected: Boolean = false,
    val ip: String = "",
    val rssiDbm: Int = 0,
    val ssid: String = "",
    val apActive: Boolean = false,
    val apSsid: String = "",
    val apClients: Int = 0,
    val apOffInS: Int = 0,
    val bleOn: Boolean = false,
    val mdns: String = "",
    /**
     * El modo WiFi EFECTIVO, que puede no ser el configurado: un permiso de
     * acceso temporal levanta el AP sin cambiar el ajuste guardado. Sin
     * distinguirlos, la pantalla miente en el caso mas util.
     */
    val wifiModeNow: Int = 0,
    /** Interfaz con permiso temporal: "ap", "sta", "ble" o "" si ninguna. */
    val accessIface: String = "",
    /** Segundos que le quedan a ese permiso. */
    val accessLeftS: Int = 0,
) {
    val hasTemporaryAccess: Boolean
        get() = accessIface.isNotEmpty() && accessIface != "off" && accessLeftS > 0

    companion object {
        fun from(o: JSONObject) = NetInfo(
            wifiMode = o.optInt("wifiMode"),
            wifiModeNow = o.optInt("wifiModeNow", o.optInt("wifiMode")),
            accessIface = o.optString("accessIface", ""),
            accessLeftS = o.optInt("accessLeftS"),
            staConnected = o.optBoolean("staConnected"),
            ip = o.optString("ip", ""),
            rssiDbm = o.optInt("rssiDbm"),
            ssid = o.optString("ssid", ""),
            apActive = o.optBoolean("apActive"),
            apSsid = o.optString("apSsid", ""),
            apClients = o.optInt("apClients"),
            apOffInS = o.optInt("apOffInS"),
            bleOn = o.optBoolean("bleOn"),
            mdns = o.optString("mdns", ""),
        )
    }
}

/** Los secretos llegan como "***" si tienen valor: se escriben, no se leen. */
data class Provisioning(
    val ssid: String = "",
    val passSet: Boolean = false,
    val apPassSet: Boolean = false,
    val ingestTokenSet: Boolean = false,
    val httpPostUrl: String = "",
    val httpCaSet: Boolean = false,
    val mqttHost: String = "",
    val mqttUser: String = "",
    val mqttPassSet: Boolean = false,
    val camHost: List<String> = List(4) { "" },
    val camUser: String = "",
    val camPassSet: Boolean = false,
    /** Segunda red WiFi de respaldo. */
    val ssid2: String = "",
    val pass2Set: Boolean = false,
    /**
     * Para cada campo, "provisionado" o "vacio". El firmware no contiene
     * valores de compilacion propios de una instalacion.
     */
    val source: Map<String, String> = emptyMap(),
) {
    companion object {
        private fun isSet(o: JSONObject, key: String) = o.optString(key, "").isNotEmpty()

        fun from(o: JSONObject): Provisioning {
            val hosts = o.optJSONArray("camHost")
            return Provisioning(
                ssid = o.optString("ssid", ""),
                passSet = isSet(o, "pass"),
                apPassSet = isSet(o, "apPass"),
                ingestTokenSet = isSet(o, "ingestToken"),
                httpPostUrl = o.optString("httpPostUrl", ""),
                httpCaSet = isSet(o, "httpCaPem"),
                mqttHost = o.optString("mqttHost", ""),
                mqttUser = o.optString("mqttUser", ""),
                mqttPassSet = isSet(o, "mqttPass"),
                camHost = (0 until 4).map { hosts?.optString(it, "") ?: "" },
                camUser = o.optString("camUser", ""),
                camPassSet = isSet(o, "camPass"),
                ssid2 = o.optString("ssid2", ""),
                pass2Set = isSet(o, "pass2"),
                source = o.optJSONObject("source")?.let { s ->
                    s.keys().asSequence().associateWith { k -> s.optString(k, "") }
                } ?: emptyMap(),
            )
        }
    }
}

data class Neighbor(
    val id: Int,
    val rssiDbm: Int,
    val ageS: Int,
    /**
     * El vecino confirma que NOS oye.
     *
     * El nodo lo manda como `theyHearMe`. La app leia `hearsMe`, que no existe,
     * asi que todos los vecinos salian como "NO te oye" — y eso es justo el
     * dato que decide si un poste esta bien puesto: oirle a el no basta.
     */
    val hearsMe: Boolean,
    /** Cuantos vecinos dice oir el. 0 si el firmware no lo manda. */
    val heard: Int = 0,
    /** Mejor y peor RSSI historico del enlace, para ver si es estable. */
    val bestDbm: Int = 0,
    val worstDbm: Int = 0,
    /** Con que nivel nos oye EL a nosotros: el sentido de vuelta. */
    val reverseDbm: Int = 0,
    /** El firmware aun considera vigente esta entrada de su tabla. */
    val alive: Boolean = true,
) {
    /** Un enlace solo sirve si va en los dos sentidos. */
    val bidirectional: Boolean get() = hearsMe

    companion object {
        fun listFrom(arr: JSONArray?): List<Neighbor> {
            if (arr == null) return emptyList()
            return (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let {
                    Neighbor(
                        id = it.optInt("id"),
                        rssiDbm = it.optInt("rssiDbm"),
                        ageS = it.optInt("ageS"),
                        hearsMe = it.optBoolean("theyHearMe"),
                        heard = it.optInt("heard"),
                        bestDbm = it.optInt("bestDbm"),
                        worstDbm = it.optInt("worstDbm"),
                        reverseDbm = it.optInt("reverseDbm"),
                        // `alive` apareció después que el resto del contrato.
                        // En firmware antiguo se reconstruye con el mismo TTL
                        // de 30 minutos que usa la tabla de vecinos.
                        alive = if (it.has("alive")) {
                            it.optBoolean("alive")
                        } else {
                            it.optInt("ageS") <= 30 * 60
                        },
                    )
                }
            }
        }
    }
}

/**
 * La red de malla en la que esta el nodo (bloque `mesh`).
 *
 * Existe porque de esta clave se deriva el codigo de emparejamiento: un nodo
 * con clave propia tiene un codigo distinto al que muestra la web de flasheo,
 * y sin ver esto el sintoma es un "codigo incorrecto" inexplicable.
 */
data class MeshInfo(
    val netName: String = "",
    /** Huella de 4 hex: identifica la red sin revelar nada de la clave. */
    val netId: String = "",
    /** true = clave propia en NVS; false = la de compilacion. */
    val customKey: Boolean = false,
    val kdf: String = "",
    val kdfIters: Int = 0,
    val kdfSalt: String = "",
) {
    companion object {
        fun from(o: JSONObject) = MeshInfo(
            netName = o.optString("netName", ""),
            netId = o.optString("netId", ""),
            customKey = o.optBoolean("customKey"),
            kdf = o.optString("kdf", ""),
            kdfIters = o.optInt("kdfIters"),
            kdfSalt = o.optString("kdfSalt", ""),
        )
    }
}

/** Resultado de un `set`: aceptacion parcial, con lo rechazado detallado. */
data class SetResult(
    val ok: Boolean,
    val applied: List<String>,
    val rejected: List<Pair<String, String>>,
    val saved: Boolean,
    val rebootNeeded: Boolean,
    val calibVersions: Map<Int, Int>,
    /**
     * Codigo de emparejamiento NUEVO tras un cambio de red de malla.
     *
     * Llega en la misma respuesta que aplica el cambio, y hay que guardarlo
     * ANTES de reiniciar el nodo: despues, el codigo viejo ya no vale y el
     * nodo solo se recupera por el puerto serie o reflasheando.
     */
    val newPairingCode: String = "",
    val newNetId: String = "",
) {
    /**
     * El nodo ignoro TODO lo que se le mando.
     *
     * El firmware pone `ok = applied.size() > 0` (config_link.cpp:1022) y su
     * applySettings maneja una lista fija de campos: los que no estan en ella
     * caen al suelo sin aparecer en `applied` ni en `rejected`. Esa
     * combinacion —las dos listas vacias— es la unica senal de que el nodo no
     * conoce el campo que se le envio.
     *
     * Distinguirlo importa porque el remedio es opuesto: un rechazo se
     * corrige cambiando el valor, y esto solo se corrige con otro firmware.
     * Sin la distincion, la app decia "no se pudo guardar" y el tecnico
     * reintentaba en el poste hasta rendirse.
     */
    val ignoredEverything: Boolean
        get() = !ok && applied.isEmpty() && rejected.isEmpty()

    val summary: String
        get() = buildString {
            if (ignoredEverything) {
                append(
                    "el nodo no reconocio ninguno de esos campos: su firmware no " +
                        "los admite por este canal"
                )
                return@buildString
            }
            append("${applied.size} aplicado")
            if (applied.size != 1) append("s")
            if (rejected.isNotEmpty()) append(", ${rejected.size} rechazado")
            if (rejected.size > 1) append("s")
            if (saved) append(" y guardado")
        }

    companion object {
        fun from(o: JSONObject): SetResult {
            val appliedArr = o.optJSONArray("applied")
            val applied = (0 until (appliedArr?.length() ?: 0))
                .map { appliedArr!!.optString(it, "") }
            val rejArr = o.optJSONArray("rejected")
            val rejected = (0 until (rejArr?.length() ?: 0)).mapNotNull { i ->
                rejArr!!.optJSONObject(i)?.let {
                    it.optString("field", "?") to it.optString("why", "?")
                }
            }
            val versions = mutableMapOf<Int, Int>()
            o.optJSONObject("calibVersion")?.let { cv ->
                for (key in cv.keys()) {
                    key.toIntOrNull()?.let { versions[it] = cv.optInt(key) }
                }
            }
            val mesh = o.optJSONObject("mesh")
            return SetResult(
                ok = o.optBoolean("ok"),
                applied = applied,
                rejected = rejected,
                saved = o.optBoolean("saved"),
                rebootNeeded = o.optBoolean("rebootNeeded"),
                calibVersions = versions,
                newPairingCode = mesh?.optString("newPairingCode", "").orEmpty(),
                newNetId = mesh?.optString("netId", "").orEmpty(),
            )
        }
    }
}

/** Todo lo que la app conoce de un nodo conectado. */
data class NodeSnapshot(
    val status: Status? = null,
    val settings: NodeSettings? = null,
    val site: Site? = null,
    val cams: List<CamCalib> = emptyList(),
    val net: NetInfo? = null,
    val prov: Provisioning? = null,
    val mesh: MeshInfo? = null,
    val neighbors: List<Neighbor> = emptyList(),
    /** null = no se ha pedido todavia, o el firmware no tiene la seccion. */
    val datos: DatosConfig? = null,
    val lecturas: Lecturas? = null,
)

// =====================================================================
// Seccion "datos" del enlace (docs/config-link.md §12): canales Modbus y uso
// del puerto RS-485. Solo existe en firmware con 045fdd2 o posterior; un
// nodo anterior no la manda y NodeSnapshot.datos queda en null.
// =====================================================================

/** Uso del puerto RS-485. Es UNO: o la Heltec pregunta (modbus) o escucha (tunel). */
enum class ModoPuerto(val wire: String, val label: String) {
    MODBUS("modbus", "Modbus"),
    TUNEL("tunel", "Tunel"),
    OFF("off", "Apagado");

    companion object {
        fun of(s: String?): ModoPuerto = entries.firstOrNull { it.wire == s } ?: OFF
    }
}

/** Prioridad de un canal o de su alarma, como la escribe el firmware. */
val PRIORIDADES = listOf("info", "aviso", "critica")

/**
 * Fuente de un canal (docs/datos-genericos.md §2). Un canal sin fuente
 * es Modbus, como en la v2: por eso MODBUS no viaja en el JSON.
 */
enum class Fuente(val wire: String, val label: String, val usaPin: Boolean) {
    MODBUS("modbus", "Modbus", false),
    DIN("din", "Entrada digital", true),
    DOUT("dout", "Salida / relé", true),
    PULSOS("pulsos", "Pulsos", true),
    ADC("adc", "Analógica", true),
    SISTEMA("sistema", "El propio nodo", false),
    GPS("gps", "GPS", false);

    companion object {
        fun of(s: String?): Fuente = entries.firstOrNull { it.wire == s } ?: MODBUS
    }
}

/** Magnitudes de las fuentes sin pin, con el tipo que les fija el firmware
 *  (fuentes_locales.cpp, tipoDeMagnitud). */
val MAGNITUDES: Map<Fuente, List<Pair<String, String>>> = mapOf(
    Fuente.SISTEMA to listOf(
        "bateria_mv" to "mv", "bateria_pct" to "pct", "temp_interna" to "temp", "uptime" to "cont",
    ),
    Fuente.GPS to listOf(
        "posicion" to "pos", "altitud" to "alt", "velocidad" to "vel",
        "satelites" to "cont", "distancia" to "dist",
    ),
)

fun tipoDeMagnitud(magnitud: String?): String? =
    MAGNITUDES.values.flatten().firstOrNull { it.first == magnitud }?.second

/** Tipos compuestos: no son un numero, asi que ni umbral ni banda muerta. */
val TIPOS_COMPUESTOS = setOf("pos", "foco")

/**
 * Nombre de un pin para el instalador. En la placa base rev. A (datos.placa
 * = "base_a") las salidas y las analogicas van por I2C y el firmware las
 * numera como pines virtuales: 100+n el expansor TCA9554, 200+n el ADS1115.
 */
fun nombrePin(pin: Int, placa: String?): String = when {
    pin == 100 -> "Relé (P0)"
    pin in 101..107 -> "Expansor P${pin - 100}"
    pin == 200 -> "AIN0 · 4-20 mA"
    pin == 201 -> "AIN1 · entrada 12/24 V"
    pin == 202 -> "AIN2 · entrada solar"
    pin == 203 -> "AIN3 · 0-30 V"
    placa == "base_a" && pin in 2..5 -> "IN${pin - 1} (GPIO $pin)"
    else -> "GPIO $pin"
}

data class Canal(
    val canal: Int,
    val tipo: String,
    val fuente: Fuente = Fuente.MODBUS,
    val esclavo: Int = 1,
    val fn: Int = 4,
    val reg: Int = 0,
    val nregs: Int = 1,
    val signo: Boolean = false,
    val x: Double = 1.0,
    val per: Int = 300,
    val db: Double = 0.0,
    val prio: String = "info",
    /** "alto", "bajo" o null (sin umbral). */
    val umbral: String? = null,
    val limite: Double? = null,
    val hist: Double = 0.0,
    val alarma: String = "critica",
    // --- fuentes locales (contrato v3) ---
    val pin: Int? = null,
    val pullup: Boolean = true,
    val invertir: Boolean = false,
    /** dout: canal cuya alarma sigue la salida (regla local). */
    val sigue: Int? = null,
    /** adc: ohmios del shunt del lazo 4-20 mA. 0 = modo tension. */
    val shunt: Double = 0.0,
    val a4: Double? = null,
    val a20: Double? = null,
    /** sistema y gps: que magnitud lee. */
    val magnitud: String? = null,
    /** gps distancia: centro de la geovalla, en grados. */
    val baseLat: Double? = null,
    val baseLon: Double? = null,
    /**
     * Campos que esta version de la app no conoce, tal cual llegaron. Se
     * devuelven al guardar: si no, editar un canal en la app borraria en el
     * nodo lo que haya anadido un firmware mas nuevo.
     */
    val extras: String = "{}",
) {
    /** Lo que se manda en set: solo los campos de su fuente, como canalAJson del firmware. */
    fun toJson(): JSONObject {
        val o = JSONObject(extras).put("canal", canal).put("tipo", tipo)
        if (fuente != Fuente.MODBUS) o.put("fuente", fuente.wire)
        when (fuente) {
            Fuente.MODBUS -> o.put("esclavo", esclavo).put("fn", fn).put("reg", reg)
                .put("nregs", nregs).put("signo", signo).put("x", x)
            Fuente.DIN -> o.put("pin", pin).put("pullup", pullup).put("invertir", invertir)
            Fuente.DOUT -> o.put("pin", pin).put("invertir", invertir)
                .put("sigue", sigue ?: JSONObject.NULL)
            Fuente.PULSOS -> o.put("pin", pin).put("pullup", pullup).put("x", x)
            Fuente.ADC -> {
                o.put("pin", pin).put("shunt", shunt)
                if (shunt > 0) o.put("a4", a4 ?: 0.0).put("a20", a20 ?: 0.0) else o.put("x", x)
            }
            Fuente.SISTEMA -> o.put("magnitud", magnitud)
            Fuente.GPS -> {
                o.put("magnitud", magnitud)
                if (magnitud == "distancia") o.put("baseLat", baseLat ?: 0.0).put("baseLon", baseLon ?: 0.0)
            }
        }
        o.put("per", per).put("db", db).put("prio", prio)
        if (umbral != null) {
            o.put("umbral", umbral).put("limite", limite ?: 0.0).put("hist", hist).put("alarma", alarma)
        } else if (fuente != Fuente.MODBUS) {
            o.put("umbral", JSONObject.NULL)
        }
        return o
    }

    /** Una linea para la lista: lo que hay que ver sin abrir el editor. */
    fun resumen(placa: String? = null): String = buildString {
        when (fuente) {
            Fuente.MODBUS -> {
                append("esclavo $esclavo · ").append(if (fn == 3) "holding" else "input")
                append(" $reg")
                if (nregs == 2) append("+1")
                if (x != 1.0) append(" · ×").append(fmtNum(x))
            }
            Fuente.DIN, Fuente.PULSOS -> {
                append(fuente.label).append(" · ").append(pin?.let { nombrePin(it, placa) } ?: "sin pin")
                if (fuente == Fuente.PULSOS && x != 1.0) append(" · ×").append(fmtNum(x))
                if (invertir) append(" · invertida")
            }
            Fuente.DOUT -> {
                append(fuente.label).append(" · ").append(pin?.let { nombrePin(it, placa) } ?: "sin pin")
                sigue?.let { append(" · sigue al canal $it") }
            }
            Fuente.ADC -> {
                append(fuente.label).append(" · ").append(pin?.let { nombrePin(it, placa) } ?: "sin pin")
                if (shunt > 0) append(" · 4-20 mA ${fmtNum(a4 ?: 0.0)}–${fmtNum(a20 ?: 0.0)}")
                else if (x != 1.0) append(" · ×").append(fmtNum(x)).append("/mV")
            }
            Fuente.SISTEMA, Fuente.GPS -> {
                append(fuente.label).append(" · ").append(magnitud ?: "?")
                if (magnitud == "distancia") append(" a ${baseLat ?: 0.0}, ${baseLon ?: 0.0}")
            }
        }
        if (umbral != null) append(" · $umbral ").append(fmtNum(limite ?: 0.0))
    }

    companion object {
        private val CONOCIDOS = setOf(
            "canal", "tipo", "fuente", "esclavo", "fn", "reg", "nregs", "signo", "x", "per", "db",
            "prio", "umbral", "limite", "hist", "alarma", "pin", "pullup", "invertir", "sigue",
            "shunt", "a4", "a20", "magnitud", "baseLat", "baseLon",
        )

        private fun JSONObject.dobleONulo(k: String): Double? =
            if (has(k) && !isNull(k)) optDouble(k) else null

        fun from(o: JSONObject) = Canal(
            canal = o.optInt("canal"),
            tipo = o.optString("tipo"),
            fuente = Fuente.of(o.optString("fuente").ifEmpty { null }),
            pin = if (o.has("pin") && !o.isNull("pin")) o.optInt("pin") else null,
            pullup = o.optBoolean("pullup", true),
            invertir = o.optBoolean("invertir", false),
            sigue = if (o.has("sigue") && !o.isNull("sigue")) o.optInt("sigue") else null,
            shunt = o.optDouble("shunt", 0.0),
            a4 = o.dobleONulo("a4"),
            a20 = o.dobleONulo("a20"),
            magnitud = o.optString("magnitud").ifEmpty { null },
            baseLat = o.dobleONulo("baseLat"),
            baseLon = o.dobleONulo("baseLon"),
            extras = JSONObject().also { e ->
                o.keys().forEach { k -> if (k !in CONOCIDOS) e.put(k, o.get(k)) }
            }.toString(),
            esclavo = o.optInt("esclavo", 1),
            fn = o.optInt("fn", 4),
            reg = o.optInt("reg"),
            nregs = o.optInt("nregs", 1),
            signo = o.optBoolean("signo", false),
            x = o.optDouble("x", 1.0),
            per = o.optInt("per", 300),
            db = o.optDouble("db", 0.0),
            prio = o.optString("prio", "info"),
            umbral = if (o.isNull("umbral")) null else o.optString("umbral").ifEmpty { null },
            limite = if (o.has("limite") && !o.isNull("limite")) o.optDouble("limite") else null,
            hist = o.optDouble("hist", 0.0),
            alarma = o.optString("alarma", "critica"),
        )

        fun fmtNum(v: Double): String =
            if (v == Math.floor(v) && kotlin.math.abs(v) < 1e9) v.toLong().toString() else v.toString()
    }
}

data class DatosConfig(
    val modo: ModoPuerto = ModoPuerto.MODBUS,
    val baudios: Int = 9600,
    val muestreoS: Int = 5,
    val intervaloS: Int = 60,
    val presupuesto: Int = 46,
    val tunelBaudios: Int = 9600,
    /** 65535 = cualquier router. */
    val tunelDestino: Int = 65535,
    val maxCanales: Int = 16,
    val tipos: List<String> = emptyList(),
    val canales: List<Canal> = emptyList(),
    // --- contrato v3 (docs/datos-genericos.md §4). null en firmware v2 ---
    /** "heltec" o "base_a" (placa base rev. A, con rele y ADC por I2C). */
    val placa: String? = null,
    val gpsRx: Int = 47,
    val gpsTx: Int = 48,
    val gpsBaudios: Int = 9600,
    val gpsEsperaS: Int = 60,
    /** 0 = siempre despierto; 300..86400 = nodo dormido (collar). */
    val cicloS: Int = 0,
    val ventanaS: Int = 600,
    /** Pines que admite cada fuente con pin ("din", "dout", "pulsos", "adc"). */
    val pines: Map<String, List<Int>> = emptyMap(),
) {
    /** El nodo entiende fuentes, GPS y nodo dormido. */
    val v3: Boolean get() = placa != null

    companion object {
        fun from(o: JSONObject): DatosConfig {
            val bus = o.optJSONObject("bus") ?: JSONObject()
            val tun = o.optJSONObject("tunel") ?: JSONObject()
            val gps = o.optJSONObject("gps") ?: JSONObject()
            val dor = o.optJSONObject("dormido") ?: JSONObject()
            val pin = o.optJSONObject("pines") ?: JSONObject()
            val tipos = o.optJSONArray("tipos")
            val canales = o.optJSONArray("canales")
            return DatosConfig(
                placa = o.optString("placa").ifEmpty { null },
                gpsRx = gps.optInt("rx", 47),
                gpsTx = gps.optInt("tx", 48),
                gpsBaudios = gps.optInt("baudios", 9600),
                gpsEsperaS = gps.optInt("esperaS", 60),
                cicloS = dor.optInt("cicloS", 0),
                ventanaS = dor.optInt("ventanaS", 600),
                pines = pin.keys().asSequence().associateWith { k ->
                    val a = pin.optJSONArray(k)
                    (0 until (a?.length() ?: 0)).map { a!!.optInt(it) }
                },
                modo = ModoPuerto.of(o.optString("modo")),
                baudios = bus.optInt("baudios", 9600),
                muestreoS = bus.optInt("muestreoS", 5),
                intervaloS = bus.optInt("intervaloS", 60),
                presupuesto = bus.optInt("presupuesto", 46),
                tunelBaudios = tun.optInt("baudios", 9600),
                tunelDestino = tun.optInt("destino", 65535),
                maxCanales = o.optInt("maxCanales", 16),
                tipos = (0 until (tipos?.length() ?: 0)).map { tipos!!.optString(it) },
                canales = (0 until (canales?.length() ?: 0))
                    .mapNotNull { canales!!.optJSONObject(it)?.let(Canal::from) },
            )
        }
    }
}

data class LecturaCanal(
    val canal: Int,
    val valor: Double? = null,
    val unidad: String = "",
    /**
     * Codigo de value_types.h: 1 sin respuesta, 2 CRC, 3 respuesta rara, 4 fuera
     * de rango, 5 lazo 4-20 mA abierto, 6 GPS sin fix.
     */
    val error: Int? = null,
    val sinLectura: Boolean = false,
    val haceS: Int? = null,
    val alarma: Boolean = false,
    /** Canal de posicion: el firmware la manda en grados, no en `valor`. */
    val lat: Double? = null,
    val lon: Double? = null,
) {
    fun textoError(): String = when {
        error == null -> ""
        error and 0x80 != 0 -> "excepción Modbus ${error and 0x7f}"
        error == 1 -> "sin respuesta"
        error == 2 -> "CRC"
        error == 3 -> "respuesta rara"
        error == 4 -> "fuera de rango"
        error == 5 -> "lazo abierto: cable cortado o sensor sin alimentar"
        error == 6 -> "GPS sin posición"
        else -> "error $error"
    }

    /** El valor para leerlo en la lista, con su unidad. */
    fun texto(): String = when {
        lat != null && lon != null -> "%.6f, %.6f".format(java.util.Locale.ROOT, lat, lon)
        else -> "${Canal.fmtNum(valor ?: 0.0)} ${if (unidad == "C") "°C" else unidad}".trim()
    }

    companion object {
        fun from(o: JSONObject) = LecturaCanal(
            lat = if (o.has("lat") && !o.isNull("lat")) o.optDouble("lat") else null,
            lon = if (o.has("lon") && !o.isNull("lon")) o.optDouble("lon") else null,
            canal = o.optInt("canal"),
            valor = if (o.has("valor") && !o.isNull("valor")) o.optDouble("valor") else null,
            unidad = o.optString("unidad"),
            error = if (o.has("error")) o.optInt("error") else null,
            sinLectura = o.optBoolean("sinLectura", false),
            haceS = if (o.has("haceS")) o.optInt("haceS") else null,
            alarma = o.optBoolean("alarma", false),
        )
    }
}

data class Lecturas(
    val modo: ModoPuerto = ModoPuerto.OFF,
    val modbusOk: Long = 0,
    val modbusFallos: Long = 0,
    val ultimoErr: Int = 0,
    val tramas: Long = 0,
    val tunelTramas: Long = 0,
    val canales: List<LecturaCanal> = emptyList(),
    /** Receptor GPS (solo si el nodo tiene canales GPS): fix, satelites y posicion. */
    val gpsFix: Boolean? = null,
    val gpsSats: Int = 0,
    val gpsLat: Double? = null,
    val gpsLon: Double? = null,
) {
    fun de(canal: Int): LecturaCanal? = canales.firstOrNull { it.canal == canal }

    companion object {
        fun from(o: JSONObject): Lecturas {
            val arr = o.optJSONArray("canales")
            val g = o.optJSONObject("gps")
            return Lecturas(
                gpsFix = g?.optBoolean("fix"),
                gpsSats = g?.optInt("sats") ?: 0,
                gpsLat = g?.takeIf { it.has("lat") }?.optDouble("lat"),
                gpsLon = g?.takeIf { it.has("lon") }?.optDouble("lon"),
                modo = ModoPuerto.of(o.optString("modo")),
                modbusOk = o.optLong("modbusOk"),
                modbusFallos = o.optLong("modbusFallos"),
                ultimoErr = o.optInt("ultimoErr"),
                tramas = o.optLong("tramas"),
                tunelTramas = o.optLong("tunelTramas"),
                canales = (0 until (arr?.length() ?: 0))
                    .mapNotNull { arr!!.optJSONObject(it)?.let(LecturaCanal::from) },
            )
        }
    }
}


/**
 * Error del protocolo. `code` es uno de los de docs/config-link.md; se traduce
 * a un mensaje para el tecnico, no se le ensena el codigo crudo.
 */
class NodeError(val code: String, val detail: String = "") :
    Exception(humanize(code, detail)) {

    companion object {
        fun humanize(code: String, detail: String): String = when (code) {
            // Ojo con este texto: la app renueva sola la sesion caducada, asi
            // que si este mensaje llega es que el nodo rechazo la prueba
            // criptografica de verdad. Aun asi se menciona el detalle, porque
            // el otro camino posible es una renovacion fallida.
            // El codigo se deriva de la clave de la MALLA, asi que lo mas
            // probable no es un dedazo: es que el codigo sea de otra red. No se
            // nombra la red porque en el instante del auth no se conoce (el
            // firmware no manda netId en el hello; solo en get:status, que ya
            // exige sesion).
            "auth" -> "El nodo rechazó el código. Lo más habitual es que sea de " +
                "OTRA red de malla: léelo del propio nodo (menú Móvil) o " +
                "calcúlalo con la frase de paso de esta red" +
                if (detail.isNotEmpty()) " ($detail)" else ""
            "needsinit" -> "Esta placa esta SIN INICIALIZAR: no se puede " +
                "configurar hasta darla de alta"
            "code" -> "El código de alta no es el que muestra la pantalla del nodo"
            "already" -> "Esta placa ya esta dada de alta"
            "invalid" -> "El nodo rechazo los datos del alta" +
                if (detail.isNotEmpty()) ": $detail" else ""
            "locked" -> "Nodo bloqueado por intentos fallidos" +
                if (detail.isNotEmpty()) " ($detail)" else ""
            "range" -> "Valor fuera de rango" +
                if (detail.isNotEmpty()) ": $detail" else ""
            "nvs" -> "El nodo no pudo guardar en su memoria"
            "busy" -> "El nodo esta ocupado" +
                if (detail.isNotEmpty()) " ($detail)" else ""
            "toobig" -> "Peticion demasiado grande para el nodo"
            "badjson" -> "El nodo no entendio la peticion"
            "unknownop" -> "Este firmware no conoce la operación" +
                if (detail.isNotEmpty()) " '$detail'" else ""
            "unsupported" -> "No disponible en este firmware" +
                if (detail.isNotEmpty()) " ($detail)" else ""
            else -> "Error del nodo: $code" +
                if (detail.isNotEmpty()) " ($detail)" else ""
        }
    }
}
