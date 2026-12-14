package io.github.mmartinez91.rcr.transport

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.util.Log
import io.github.mmartinez91.rcr.core.Role
import io.github.mmartinez91.rcr.core.TransportKind
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow

/**
 * Un nodo visto por el aire, antes de conectarse a el.
 *
 * Lo interesante de esto es lo que se sabe SIN conectar: rol, bateria y si
 * tiene posicion. Un tecnico que llega a un despliegue de seis postes ve de
 * un vistazo cual es el que le falta configurar, sin ir emparejando uno a uno.
 */
data class DiscoveredNode(
    val kind: TransportKind,
    /** MAC en BLE, host o IP en WiFi. Es la direccion con la que se conecta. */
    val address: String,
    val advertisedName: String,
    val nodeId: Int = 0,
    /**
     * Rol segun el ANUNCIO, que en el firmware actual sale de la macro de
     * configuracion persistente del nodo (Settings.role()).
     * En una placa de fabrica vale 255, o sea Role.UNSET. No sirve para pintar
     * el rol de un nodo ya en servicio: para eso, status.roleName.
     */
    val role: Role? = null,
    /**
     * Version de la TRAMA DE MALLA (RCR_VERSION), no el `proto` del enlace de
     * configuracion. Son dos numeros distintos y antes compartian nombre.
     */
    val rcrVersion: Int = 0,
    val rssi: Int? = null,
    val batteryPct: Int? = null,
    /**
     * Hay una sesion de configuracion abierta: otro tecnico esta conectado.
     *
     * Es lo que significa el bit 0 del byte de banderas
     * (src/ble_link.cpp:75 = cfglink::sessionActive()). La app lo leia como
     * "alarma activa", asi que cada nodo con alguien conectado aparecia EN
     * ALARMA. Los bits 1 y 2 no se ponen nunca en este firmware.
     */
    val sessionOpen: Boolean = false,
    /** El nodo se anuncia como SIN INICIALIZAR (nombre "RCR-S/I-0"). */
    val looksVirgin: Boolean = false,
    val lastSeenMs: Long = System.currentTimeMillis(),
) {
    val key: String get() = "${kind.name}:$address"

    /**
     * Lo mejor que se puede decir SIN conectar.
     *
     * Una placa sin inicializar no tiene identidad: todas se anuncian igual, y
     * ponerles un nombre inventado haria creer que son distintas. Se las
     * distingue por su direccion BLE, que es lo unico propio que tienen.
     */
    val title: String
        get() = when {
            looksVirgin -> "Placa sin inicializar"
            role != null && role != Role.UNSET && nodeId > 0 -> "${role.short}-$nodeId"
            nodeId > 0 -> "Nodo $nodeId"
            advertisedName.isNotEmpty() -> advertisedName
            else -> address
        }

    val subtitle: String
        get() = buildString {
            append(kind.label)
            batteryPct?.let { append("  ·  batería $it %") }
            rssi?.let { append("  ·  $it dBm") }
            if (looksVirgin) append("  ·  SIN INICIALIZAR")
            if (sessionOpen) append("  ·  otro técnico conectado")
        }
}

/**
 * Escaneo BLE filtrado por el service UUID del nodo.
 *
 * Se filtra en el sistema y no en la app a proposito: en una ciudad hay
 * decenas de dispositivos anunciandose, y filtrar en el chip es lo que evita
 * despertar la CPU del movil con cada uno.
 */
@SuppressLint("MissingPermission")
class BleScanner(context: Context) {

    private val adapter: BluetoothAdapter? =
        (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    val available: Boolean get() = adapter != null
    val enabled: Boolean get() = adapter?.isEnabled == true

    fun deviceFor(address: String): BluetoothDevice? =
        try {
            adapter?.getRemoteDevice(address)
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "direccion BLE invalida: $address", e)
            null
        }

    /**
     * Emite la lista acumulada cada vez que aparece o se refresca un nodo.
     * Se acumula en lugar de emitir hallazgos sueltos para que la pantalla no
     * tenga que llevar ella el estado.
     */
    fun scan(): Flow<List<DiscoveredNode>> = callbackFlow {
        val scanner = adapter?.bluetoothLeScanner
        if (scanner == null) {
            trySend(emptyList())
            awaitClose { }
            return@callbackFlow
        }

        val found = LinkedHashMap<String, DiscoveredNode>()

        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val node = parse(result) ?: return
                found[node.key] = node
                trySend(found.values.sortedBy { it.nodeId.takeIf { n -> n > 0 } ?: 9999 })
            }

            override fun onBatchScanResults(results: MutableList<ScanResult>) {
                for (r in results) parse(r)?.let { found[it.key] = it }
                trySend(found.values.sortedBy { it.nodeId.takeIf { n -> n > 0 } ?: 9999 })
            }

            override fun onScanFailed(errorCode: Int) {
                Log.w(TAG, "escaneo BLE fallido: $errorCode")
                close(IllegalStateException("el escaneo Bluetooth fallo ($errorCode)"))
            }
        }

        // SIN filtro por service UUID, y no es un descuido.
        //
        // El firmware llama a addServiceUUID() (src/ble_link.cpp:187), pero
        // antes llama a setAdvertisementData(), que en la libreria de Arduino
        // (BLEAdvertising.cpp) pone m_customAdvData=true y ANULA el payload
        // autogenerado. Resultado: el service UUID no llega nunca al aire, y un
        // ScanFilter por UUID no puede casar ni con los UUID corregidos.
        //
        // Se escanea todo y se descarta en parse() por el contenido del anuncio.
        val settings = ScanSettings.Builder()
            // LOW_LATENCY gasta mas bateria, pero el escaneo dura los segundos
            // que el tecnico esta mirando la lista, no todo el dia.
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build()

        try {
            scanner.startScan(emptyList(), settings, callback)
        } catch (e: SecurityException) {
            close(e)
            return@callbackFlow
        }

        awaitClose {
            try {
                scanner.stopScan(callback)
            } catch (e: SecurityException) {
                Log.w(TAG, "no se pudo parar el escaneo", e)
            }
        }
    }

    /**
     * Lee el anuncio recorriendo las estructuras AD a mano.
     *
     * POR QUE NO getManufacturerSpecificData()
     * El firmware escribe SEIS BYTES CRUDOS en la estructura 0xFF
     * (src/ble_link.cpp:68-79) sin anteponer un Company Identifier, y la
     * libreria de Arduino tampoco lo antepone. Pero Android interpreta
     * SIEMPRE los dos primeros octetos de una estructura 0xFF como company
     * ID: la SparseArray que devuelve ScanRecord queda indexada por el
     * nodeId en little-endian, y los datos son los CUATRO bytes restantes.
     *
     * Consecuencia de pedirlo con la API: getManufacturerSpecificData(0xFFFF)
     * devuelve null siempre —65535 es un nodeId prohibido— y, aunque
     * devolviera algo, todos los desplazamientos estarian corridos en 2.
     *
     * Asi que se parsea el payload entero. La estructura AD es
     * [longitud][tipo][datos...], donde longitud incluye el byte de tipo.
     */
    private fun manufacturerPayload(adv: ByteArray?): ByteArray? {
        if (adv == null) return null
        var i = 0
        while (i < adv.size) {
            val len = adv[i].toInt() and 0xFF
            if (len == 0) break                      // relleno: fin del payload
            if (i + len >= adv.size + 1) break       // longitud que se sale
            val type = adv[i + 1].toInt() and 0xFF
            if (type == AD_MANUFACTURER) {
                val from = i + 2
                val to = minOf(i + 1 + len, adv.size)
                if (to > from) return adv.copyOfRange(from, to)
                return null
            }
            i += len + 1
        }
        return null
    }

    /**
     * Convierte un resultado de escaneo en un nodo, o null si no lo es.
     *
     * Se escanea sin filtro (el firmware no emite service UUID al aire), asi
     * que este metodo es el que separa un nodo RCR del resto del Bluetooth del
     * entorno. Descarta rapido para no despertar la CPU con cada baliza.
     */
    private fun parse(result: ScanResult): DiscoveredNode? {
        val record = result.scanRecord ?: return null
        val name = record.deviceName ?: ""
        val man = manufacturerPayload(record.bytes) ?: return null
        if (man.size < 6) return null

        val nodeId = (man[0].toInt() and 0xFF) or ((man[1].toInt() and 0xFF) shl 8)
        val roleByte = man[2].toInt() and 0xFF
        val rcrVersion = man[3].toInt() and 0xFF
        val battery = man[4].toInt() and 0xFF
        val flags = man[5].toInt() and 0xFF

        // Discriminador. El nombre es la senal fuerte, pero llega en la
        // respuesta de escaneo y puede no estar en el primer paquete; por eso
        // hay una segunda via por la version de trama.
        // Sin el nombre, la version sola era un filtro de un byte: cualquier
        // aparato con datos de fabricante y un 1..63 en el cuarto octeto
        // entraba en la lista ("Nodo 76 · batería 126 %"). El anuncio del
        // firmware mide EXACTAMENTE 6 bytes (src/ble_link.cpp, construirAnuncio)
        // con un rol conocido y una bateria en porcentaje; se exige todo eso.
        val formaNuestra = man.size == 6 && rcrVersion in 1..63 && battery <= 100 &&
            (roleByte in 0..2 || roleByte == 0xFF) && (flags and 0xFE) == 0
        val looksLikeUs = name.startsWith(NAME_PREFIX) || formaNuestra
        if (!looksLikeUs) return null

        return DiscoveredNode(
            kind = TransportKind.BLE,
            address = result.device.address,
            advertisedName = name,
            nodeId = nodeId,
            role = Role.of(roleByte),
            rcrVersion = rcrVersion,
            rssi = result.rssi,
            batteryPct = battery,
            // bit 0 = cfglink::sessionActive(). Los otros no se usan hoy.
            sessionOpen = (flags and 0x01) != 0,
            // roleName() devuelve "S/I" mientras no esta inicializado
            // (src/settings.cpp:321), y el nombre BLE es "RCR-" + displayName().
            // Es una pista para ordenar la lista; la respuesta de verdad es
            // hello.init, que exige conectar.
            looksVirgin = name.contains(VIRGIN_MARK) || roleByte == Role.UNSET.code,
        )
    }

    companion object {
        private const val TAG = "BleScanner"

        /** Tipo de estructura AD "Manufacturer Specific Data". */
        private const val AD_MANUFACTURER = 0xFF

        /** El firmware se anuncia como "RCR-" + displayName(). */
        private const val NAME_PREFIX = "RCR-"

        /** roleName() de un nodo sin inicializar: "RCR-S/I-0". */
        private const val VIRGIN_MARK = "S/I"
    }
}

/**
 * Descubrimiento en la LAN por mDNS: los nodos que ya estan en WiFi cliente
 * publican `_rcr._tcp`. Es el camino comodo en el taller, donde los seis nodos
 * estan en la misma red y no hace falta ni acercarse a ellos.
 */
class LanDiscovery(context: Context) {

    private val nsd = context.getSystemService(Context.NSD_SERVICE) as? NsdManager

    fun scan(): Flow<List<DiscoveredNode>> = callbackFlow {
        val manager = nsd
        if (manager == null) {
            trySend(emptyList())
            awaitClose { }
            return@callbackFlow
        }

        val found = LinkedHashMap<String, DiscoveredNode>()

        @Suppress("DEPRECATION")
        fun resolve(info: NsdServiceInfo) {
            manager.resolveService(info, object : NsdManager.ResolveListener {
                override fun onServiceResolved(resolved: NsdServiceInfo) {
                    val host = resolved.host?.hostAddress ?: return
                    val port = resolved.port.takeIf { it > 0 } ?: 80
                    val attrs = resolved.attributes
                    fun txt(key: String): String =
                        attrs[key]?.let { String(it, Charsets.UTF_8) } ?: ""

                    val address = if (port == 80) host else "$host:$port"
                    val node = DiscoveredNode(
                        kind = TransportKind.WIFI,
                        address = address,
                        advertisedName = txt("name").ifEmpty { resolved.serviceName },
                        nodeId = txt("id").toIntOrNull() ?: 0,
                        role = txt("role").toIntOrNull()?.let { Role.of(it) },
                        // El TXT trae `proto`, que es la version del ENLACE DE
                        // CONFIGURACION, no la de la trama de malla. No se
                        // guarda en rcrVersion: eran dos numeros distintos bajo
                        // el mismo nombre y de ahi venia la confusion.
                    )
                    found[node.key] = node
                    trySend(found.values.toList())
                }

                override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                    Log.w(TAG, "mDNS sin resolver ${info.serviceName}: $errorCode")
                }
            })
        }

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}

            override fun onServiceFound(info: NsdServiceInfo) = resolve(info)

            override fun onServiceLost(info: NsdServiceInfo) {
                found.entries.removeAll { it.value.advertisedName == info.serviceName }
                trySend(found.values.toList())
            }

            override fun onDiscoveryStopped(serviceType: String) {}

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                Log.w(TAG, "mDNS no arranco: $errorCode")
                trySend(emptyList())
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }

        manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        awaitClose {
            try {
                manager.stopServiceDiscovery(listener)
            } catch (e: IllegalArgumentException) {
                // Ya estaba parado. No es un problema.
                Log.d(TAG, "mDNS ya estaba parado", e)
            }
        }
    }

    companion object {
        private const val TAG = "LanDiscovery"
        private const val SERVICE_TYPE = "_rcr._tcp."
    }
}
