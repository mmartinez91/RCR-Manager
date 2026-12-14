package io.github.mmartinez91.rcr.transport

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothStatusCodes
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import io.github.mmartinez91.rcr.core.Transport
import io.github.mmartinez91.rcr.core.TransportKind
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.util.UUID

/**
 * El protocolo por BLE GATT.
 *
 * El ESP32-S3 no tiene Bluetooth clasico, solo BLE: no hay SPP ni
 * BluetoothSocket, hay que hablar GATT. Ver docs/config-link.md seccion 1.
 *
 * Tres cosas de este fichero no son evidentes y son las que hacen que
 * funcione en un movil de verdad:
 *
 *  1. **Se espera el ACK de cada trozo.** Android acepta una escritura GATT
 *     en vuelo. Si se lanzan cinco seguidas, las cuatro ultimas se pierden en
 *     silencio (writeCharacteristic devuelve false o BUSY) y el nodo se queda
 *     esperando un JSON que nunca se cierra.
 *  2. **El MTU se pide, no se supone.** Por defecto son 23 bytes (20 utiles).
 *     Se pide 517 y se usa lo que conceda el movil: hay telefonos que dan 23
 *     y el protocolo tiene que funcionar igual, solo con mas trozos.
 *  3. **Hay que sobreescribir las DOS versiones de onCharacteristicChanged.**
 *     La de API 33+ trae el valor como parametro; la anterior obliga a leer
 *     characteristic.value. Implementar solo una deja media flota sin
 *     notificaciones, y eso se manifiesta como "el nodo no contesta".
 */
@SuppressLint("MissingPermission")
class BleTransport(
    private val context: Context,
    private val device: BluetoothDevice,
    private val displayName: String,
    /**
     * Android ha empezado a vincular: la placa acaba de poner el PIN en su
     * OLED (solo aparece entonces, docs/config-link.md §4.8). Es el momento
     * de decirle al tecnico que lo mire.
     */
    private val onPinRequested: () -> Unit = {},
) : Transport {

    override val kind = TransportKind.BLE
    override val label: String get() = "Bluetooth · $displayName"

    /** BLE no usa token: la conexion ES la sesion. Existe por la interfaz. */
    override var session: String? = null

    private var gatt: BluetoothGatt? = null
    private var rxChar: BluetoothGattCharacteristic? = null
    private var txChar: BluetoothGattCharacteristic? = null

    @Volatile
    private var mtu = DEFAULT_MTU

    @Volatile
    private var ready: CompletableDeferred<Unit>? = null

    @Volatile
    private var connectedOk = false

    private val writeAcks = Channel<Boolean>(Channel.UNLIMITED)
    private val responses = Channel<String>(Channel.UNLIMITED)

    /** Buffer de reensamblado. Se toca desde el hilo de callbacks de Android. */
    private val incoming = StringBuilder()
    private val incomingLock = Any()

    // -----------------------------------------------------------------------

    /** Ultimo estado con el que Android cerro el enlace (133 = GATT_ERROR). */
    @Volatile
    private var lastStatus = 0

    /**
     * Abre el enlace, con UN reintento si Android devuelve 133.
     *
     * 133 es el error generico de la pila Bluetooth de Android: sale en menos
     * de medio segundo, sin llegar al nodo, sobre todo justo despues de una
     * busqueda o con el enlace anterior aun cerrandose. El segundo intento,
     * con una pausa corta, entra casi siempre. Antes el tecnico veia
     * "Bluetooth desconectado (estado 133)" y tenia que adivinar que bastaba
     * con volver a tocar.
     */
    override suspend fun open() {
        try {
            openOnce()
        } catch (e: IOException) {
            if (lastStatus != GATT_ERROR_133) throw e
            Log.w(TAG, "GATT 133 al conectar: se reintenta una vez")
            delay(RETRY_133_MS)
            try {
                openOnce()
            } catch (e2: IOException) {
                if (lastStatus == GATT_ERROR_133) {
                    throw IOException(
                        "Android no pudo abrir el Bluetooth con el nodo (error 133). " +
                            "Comprueba que está cerca y con el Bluetooth abierto, y " +
                            "vuelve a intentarlo.",
                    )
                }
                throw e2
            }
        }
    }

    private suspend fun openOnce() {
        if (connectedOk && gatt != null) return
        lastStatus = 0
        sawBonding = false
        authRejected = false
        cccdPendingBond = false
        val bondedAtStart = device.bondState == BluetoothDevice.BOND_BONDED

        val gate = CompletableDeferred<Unit>()
        ready = gate
        connectedOk = false
        synchronized(incomingLock) { incoming.setLength(0) }

        val receiver = registerBondReceiver()
        try {
            gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE)
                ?: throw IOException("el sistema no dejo abrir GATT")

            // Conectar, descubrir servicios, negociar MTU y activar
            // notificaciones son cuatro idas y venidas. En un movil despejado
            // son 300 ms; con la pantalla apagada o el nodo al limite de
            // cobertura, varios segundos. Si la placa pide PIN (firmware con
            // LE Secure Connections, docs/config-link.md §4.8), el tecnico
            // tiene que leerlo en la OLED y teclearlo: mientras Android este
            // vinculando se espera hasta BOND_TIMEOUT_MS.
            try {
                val t0 = System.currentTimeMillis()
                while (!gate.isCompleted) {
                    val elapsed = System.currentTimeMillis() - t0
                    val limite = if (sawBonding) BOND_TIMEOUT_MS else CONNECT_TIMEOUT_MS
                    if (elapsed >= limite) {
                        throw IOException(
                            if (sawBonding) {
                                "No se completó la vinculación: teclea en el móvil el PIN " +
                                    "de 6 cifras que muestra la pantalla del nodo."
                            } else {
                                "el nodo no completo la conexion Bluetooth"
                            },
                        )
                    }
                    withTimeoutOrNull(POLL_MS) { gate.await() }
                }
                gate.await()
            } catch (e: Throwable) {
                // Un GATT abierto y no cerrado agota los 7 slots del movil: a la
                // cuarta o quinta conexion fallida ya no conecta con nada, y eso
                // parece un problema del nodo.
                close()
                throw traducirFalloDeSeguridad(e, bondedAtStart)
            }
            connectedOk = true
        } finally {
            runCatching { context.unregisterReceiver(receiver) }
        }
    }

    // --- vinculacion (LE Secure Connections) --------------------------------

    /** Android llego a pedir el PIN durante esta conexion. */
    @Volatile
    private var sawBonding = false

    /** La placa rechazo una operacion por falta de autenticacion o cifrado. */
    @Volatile
    private var authRejected = false

    /** El CCCD fallo por seguridad: se repite en cuanto haya vinculo. */
    @Volatile
    private var cccdPendingBond = false

    private fun registerBondReceiver(): BroadcastReceiver {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, intent: Intent) {
                val dev: BluetoothDevice? = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
                }
                if (dev?.address != device.address) return
                val state = intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, BluetoothDevice.ERROR)
                val prev = intent.getIntExtra(
                    BluetoothDevice.EXTRA_PREVIOUS_BOND_STATE, BluetoothDevice.ERROR,
                )
                Log.i(TAG, "vinculo $prev -> $state")
                when (state) {
                    BluetoothDevice.BOND_BONDING -> {
                        sawBonding = true
                        onPinRequested()
                    }
                    BluetoothDevice.BOND_BONDED -> {
                        // Si el CCCD fallo por falta de vinculo, ahora entra.
                        val g = gatt
                        if (cccdPendingBond && g != null) {
                            cccdPendingBond = false
                            enableNotifications(g)
                        }
                    }
                    BluetoothDevice.BOND_NONE -> if (prev == BluetoothDevice.BOND_BONDING) {
                        failReady(PIN_FALLIDO)
                    }
                }
            }
        }
        ContextCompat.registerReceiver(
            context, receiver,
            IntentFilter(BluetoothDevice.ACTION_BOND_STATE_CHANGED),
            ContextCompat.RECEIVER_EXPORTED,
        )
        return receiver
    }

    /**
     * Convierte un fallo de la apertura en algo que el tecnico pueda hacer.
     *
     * Tres casos de seguridad, del firmware con LE Secure Connections:
     *  - Hubo vinculacion y el enlace cayo: PIN mal tecleado o cancelado (la
     *    placa corta la conexion).
     *  - El movil ya estaba vinculado y la placa lo rechaza sin pedir PIN:
     *    vinculo viejo de antes de reflashear o resetear la placa. Se intenta
     *    borrar y se pide volver a conectar.
     *  - Estados 5/15/137 sin mas: lo mismo que el primero.
     */
    private fun traducirFalloDeSeguridad(e: Throwable, bondedAtStart: Boolean): Throwable {
        val porSeguridad = authRejected || lastStatus in ESTADOS_SEGURIDAD
        // Con un vinculo viejo la placa corta en cuanto falla el cifrado, antes
        // de que llegue ningun 5/15/137: se ve un DISCONNECTED con el movil aun
        // en BONDED y sin PIN pedido, con motivo 19 (cortado por el otro
        // extremo) o 61 (fallo de integridad del cifrado). NO 8 (fuera de
        // alcance) ni 133: borrar un vinculo bueno por una caida de cobertura
        // obligaria a teclear el PIN otra vez sin motivo.
        val vinculoRechazado = porSeguridad || lastStatus in CORTES_POR_CIFRADO
        return when {
            bondedAtStart && !sawBonding && vinculoRechazado -> {
                val borrado = quitarVinculo()
                IOException(
                    if (borrado) {
                        "Este móvil tenía un vínculo antiguo con la placa (¿la has " +
                            "regrabado?). Lo he borrado: vuelve a conectar y teclea el PIN " +
                            "que muestra su pantalla."
                    } else {
                        "Este móvil tiene un vínculo antiguo con la placa (¿la has " +
                            "regrabado?). Bórralo en Ajustes de Android › Bluetooth › " +
                            "$displayName › Desvincular, y vuelve a conectar."
                    },
                )
            }
            sawBonding && (porSeguridad || e.message?.startsWith("Bluetooth desconectado") == true) ->
                IOException(PIN_FALLIDO)
            porSeguridad -> IOException(PIN_FALLIDO)
            else -> e
        }
    }

    /**
     * BluetoothDevice.removeBond() es API oculta: se llama por reflexion y,
     * si el sistema no la deja, el mensaje explica como hacerlo a mano.
     */
    private fun quitarVinculo(): Boolean = quitarVinculo(device)

    override suspend fun request(json: String): String {
        val g = gatt ?: throw IOException("Bluetooth desconectado")
        val ch = rxChar ?: throw IOException("el nodo no expone el canal de escritura")
        if (ready?.isCompleted != true) throw IOException("Bluetooth no listo")

        // Restos de una peticion anterior que llego tarde: fuera. Sin esto,
        // un reintento tras un timeout devolveria la respuesta vieja.
        while (responses.tryReceive().isSuccess) { /* descartar */ }
        while (writeAcks.tryReceive().isSuccess) { /* descartar */ }

        val payload = (json + "\n").toByteArray(Charsets.UTF_8)
        val chunk = (mtu - 3).coerceAtLeast(20)
        var off = 0
        while (off < payload.size) {
            val n = minOf(chunk, payload.size - off)
            val slice = payload.copyOfRange(off, off + n)
            if (!writeChunk(g, ch, slice)) {
                throw IOException("el movil rechazo la escritura Bluetooth")
            }
            val ok = withTimeoutOrNull(WRITE_TIMEOUT_MS) { writeAcks.receive() }
                ?: throw IOException("sin confirmacion de escritura Bluetooth")
            if (!ok) throw IOException("escritura Bluetooth fallida")
            off += n
        }

        val line = withTimeoutOrNull(REPLY_TIMEOUT_MS) { responses.receive() }
            ?: throw IOException("el nodo no contesto")
        if (line == DISCONNECTED) {
            throw IOException("Bluetooth se corto a mitad de la peticion")
        }
        return line
    }

    override fun close() {
        val g = gatt
        gatt = null
        rxChar = null
        txChar = null
        ready = null
        connectedOk = false

        // Despertar a quien este suspendido en request(), ANTES de cerrar y
        // fuera del try.
        //
        // Por que hace falta: g.close() da de baja el cliente GATT en el stack
        // de Android, asi que el onConnectionStateChange(DISCONNECTED) que
        // provocaria el g.disconnect() de abajo ya no se entrega. Sin esto, una
        // corrutina esperando la respuesta se queda parada los 20 s enteros del
        // timeout mientras el velo de "ocupado" miente en pantalla y work()
        // descarta en silencio cada intento de reconectar. El camino WiFi ya
        // libera al que espera (HttpTransport hace cancelAll); esto es la
        // simetria que faltaba.
        //
        // Fuera del try porque si el cierre lanza SecurityException, el que
        // espera tiene que despertar igual.
        responses.trySend(DISCONNECTED)
        writeAcks.trySend(false)

        try {
            g?.disconnect()
            g?.close()
        } catch (e: SecurityException) {
            Log.w(TAG, "cierre sin permiso de Bluetooth", e)
        }
    }

    // --- escritura ----------------------------------------------------------

    private fun writeChunk(
        g: BluetoothGatt,
        ch: BluetoothGattCharacteristic,
        bytes: ByteArray,
    ): Boolean = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        g.writeCharacteristic(
            ch, bytes, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        ) == BluetoothStatusCodes.SUCCESS
    } else {
        @Suppress("DEPRECATION")
        run {
            ch.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            ch.value = bytes
            g.writeCharacteristic(ch)
        }
    }

    // --- reensamblado -------------------------------------------------------

    private fun onBytes(data: ByteArray) {
        val lines = mutableListOf<String>()
        synchronized(incomingLock) {
            incoming.append(String(data, Charsets.UTF_8))
            // Un nodo que se reinicia a mitad de respuesta dejaria el buffer
            // creciendo sin fin. Se corta y se avisa: mejor un error claro que
            // memoria comida en silencio.
            if (incoming.length > MAX_RESPONSE) {
                Log.w(TAG, "respuesta > $MAX_RESPONSE B sin fin de linea: se descarta")
                incoming.setLength(0)
                return
            }
            var nl = incoming.indexOf("\n")
            while (nl >= 0) {
                val line = incoming.substring(0, nl).trim()
                incoming.delete(0, nl + 1)
                if (line.isNotEmpty()) lines.add(line)
                nl = incoming.indexOf("\n")
            }
        }
        for (line in lines) responses.trySend(line)
    }

    // --- callbacks de GATT --------------------------------------------------

    private val callback = object : BluetoothGattCallback() {

        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, newState: Int) {
            when (newState) {
                BluetoothProfile.STATE_CONNECTED -> {
                    if (!g.discoverServices()) failReady("no se pudo listar los servicios")
                }
                BluetoothProfile.STATE_DISCONNECTED -> {
                    lastStatus = status
                    // Cualquiera esperando se queda colgado si no se le avisa.
                    connectedOk = false
                    failReady("Bluetooth desconectado (estado $status)")
                    // Marcador, no cadena vacia: una cadena vacia acabaria
                    // como "el nodo no entendio la peticion", que manda al
                    // tecnico a buscar un problema de protocolo donde solo
                    // hay un enlace caido.
                    responses.trySend(DISCONNECTED)
                }
            }
        }

        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                failReady("fallo al listar servicios ($status)")
                return
            }
            val svc = g.getService(SERVICE_UUID)
            if (svc == null) {
                failReady("este dispositivo no es un nodo RCR")
                return
            }
            rxChar = svc.getCharacteristic(RX_UUID)
            txChar = svc.getCharacteristic(TX_UUID)
            if (rxChar == null || txChar == null) {
                failReady("el servicio RCR esta incompleto")
                return
            }
            // Se pide el maximo y se acepta lo que conceda el movil.
            if (!g.requestMtu(WANTED_MTU)) onMtuChanged(g, DEFAULT_MTU, BluetoothGatt.GATT_SUCCESS)
        }

        override fun onMtuChanged(g: BluetoothGatt, newMtu: Int, status: Int) {
            mtu = if (status == BluetoothGatt.GATT_SUCCESS && newMtu >= DEFAULT_MTU) {
                newMtu
            } else {
                DEFAULT_MTU
            }
            Log.i(TAG, "MTU = $mtu (trozos de ${mtu - 3} B)")
            enableNotifications(g)
        }

        override fun onDescriptorWrite(
            g: BluetoothGatt,
            descriptor: BluetoothGattDescriptor,
            status: Int,
        ) {
            if (descriptor.uuid != CCCD_UUID) return
            when {
                status == BluetoothGatt.GATT_SUCCESS -> ready?.complete(Unit)
                // Firmware con LE Secure Connections: el CCCD exige enlace
                // autenticado. Android arranca la vinculacion (dialogo del
                // PIN) y la escritura se repite en cuanto quede BONDED.
                status in ESTADOS_SEGURIDAD -> {
                    authRejected = true
                    cccdPendingBond = true
                    if (g.device.bondState == BluetoothDevice.BOND_BONDED && !sawBonding) {
                        // Vinculado y aun asi rechazado: vinculo viejo.
                        failReady("la placa rechazo el vinculo guardado ($status)")
                    } else if (g.device.bondState == BluetoothDevice.BOND_NONE) {
                        // Por si Android no la lanza solo.
                        g.device.createBond()
                    }
                }
                else -> failReady("el nodo no acepto activar las notificaciones ($status)")
            }
        }

        override fun onCharacteristicWrite(
            g: BluetoothGatt,
            ch: BluetoothGattCharacteristic,
            status: Int,
        ) {
            if (ch.uuid == RX_UUID) {
                writeAcks.trySend(status == BluetoothGatt.GATT_SUCCESS)
            }
        }

        // API 33+: el valor llega como parametro.
        override fun onCharacteristicChanged(
            g: BluetoothGatt,
            ch: BluetoothGattCharacteristic,
            value: ByteArray,
        ) {
            if (ch.uuid == TX_UUID) onBytes(value)
        }

        // API 26..32: hay que leerlo de la caracteristica.
        @Deprecated("Necesaria por debajo de API 33")
        @Suppress("DEPRECATION")
        override fun onCharacteristicChanged(
            g: BluetoothGatt,
            ch: BluetoothGattCharacteristic,
        ) {
            if (ch.uuid == TX_UUID) ch.value?.let { onBytes(it) }
        }
    }

    private fun enableNotifications(g: BluetoothGatt) {
        val tx = txChar ?: return failReady("sin canal de notificaciones")
        if (!g.setCharacteristicNotification(tx, true)) {
            failReady("el movil no activo las notificaciones")
            return
        }
        val cccd = tx.getDescriptor(CCCD_UUID)
        if (cccd == null) {
            // Sin CCCD no hay forma estandar de suscribirse. Algunos nodos
            // notifican igual, asi que se sigue adelante en lugar de abortar.
            Log.w(TAG, "la caracteristica TX no tiene CCCD; se sigue igualmente")
            ready?.complete(Unit)
            return
        }
        val value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
        val ok = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            g.writeDescriptor(cccd, value) == BluetoothStatusCodes.SUCCESS
        } else {
            @Suppress("DEPRECATION")
            run {
                cccd.value = value
                g.writeDescriptor(cccd)
            }
        }
        if (!ok) failReady("no se pudo escribir el CCCD")
    }

    private fun failReady(why: String) {
        Log.w(TAG, why)
        ready?.completeExceptionally(IOException(why))
    }

    companion object {
        private const val TAG = "BleTransport"

        /**
         * Borra el vinculo Bluetooth del movil con esa placa, si lo hay.
         * BluetoothDevice.removeBond() es API oculta: va por reflexion y, si el
         * sistema no la deja, devuelve false para que quien llama lo explique.
         */
        fun quitarVinculo(device: BluetoothDevice): Boolean = try {
            if (device.bondState == BluetoothDevice.BOND_NONE) {
                true
            } else {
                device.javaClass.getMethod("removeBond").invoke(device) as? Boolean ?: false
            }
        } catch (t: Throwable) {
            Log.w(TAG, "no se pudo borrar el vinculo", t)
            false
        }

        /**
         * Una respuesta valida siempre empieza por "{", asi que esto no puede
         * confundirse con una. Viaja por el mismo canal que las respuestas
         * para desbloquear al que este esperando en receive().
         */
        private const val DISCONNECTED = "-- enlace caido --"

        // Los del firmware (src/ble_link.cpp:18-20). NO los de
        // docs/config-link.md §2.2, que estan mal aunque sea el documento mas
        // reciente: manda lo que esta flasheado en los postes, porque NO HAY
        // OTA (src/config_http.cpp solo registra /rpc y /) y corregir el
        // firmware significa subir a cada poste con un cable.
        val SERVICE_UUID: UUID = UUID.fromString("f1a70000-0000-1000-8000-00805f9b0001")
        val RX_UUID: UUID = UUID.fromString("f1a70000-0000-1000-8000-00805f9b0002")
        val TX_UUID: UUID = UUID.fromString("f1a70000-0000-1000-8000-00805f9b0003")
        private val CCCD_UUID: UUID =
            UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        private const val DEFAULT_MTU = 23
        private const val WANTED_MTU = 517
        private const val MAX_RESPONSE = 8192

        private const val CONNECT_TIMEOUT_MS = 20_000L
        // Red de seguridad mientras Android vincula. NO es el plazo real: ese
        // lo marcan la placa (corta el SMP a los 30 s de mostrar el PIN) y
        // Android (BOND_NONE), y los dos llegan antes con su fallo. Con 40 s
        // contados desde la conexion cortaba la APP: Samsung pide antes un
        // "¿Vincular con...?" y la placa no saca el PIN hasta aceptarlo, asi
        // que con un tecnico normal no daba tiempo (probado en banco).
        private const val BOND_TIMEOUT_MS = 90_000L
        private const val POLL_MS = 500L
        // GATT_INSUFFICIENT_AUTHENTICATION, GATT_INSUFFICIENT_ENCRYPTION y
        // GATT_AUTH_FAIL: la placa exige un enlace vinculado y no lo hay.
        private val ESTADOS_SEGURIDAD = setOf(5, 15, 137)
        // Motivos de desconexion con los que la placa rechaza un vinculo que ya
        // no conoce (tras borrar su NVS): 0x13 y 0x3D.
        private val CORTES_POR_CIFRADO = setOf(19, 61)
        private const val PIN_FALLIDO =
            "PIN incorrecto o cancelado. Vuelve a conectar y teclea el PIN de 6 " +
                "cifras que muestra la pantalla del nodo."
        private const val GATT_ERROR_133 = 133
        private const val RETRY_133_MS = 700L
        private const val WRITE_TIMEOUT_MS = 6_000L
        private const val REPLY_TIMEOUT_MS = 20_000L
    }
}
