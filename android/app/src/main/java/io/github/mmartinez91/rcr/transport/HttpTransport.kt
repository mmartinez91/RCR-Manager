package io.github.mmartinez91.rcr.transport

import io.github.mmartinez91.rcr.core.Transport
import io.github.mmartinez91.rcr.core.TransportKind
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * El protocolo por HTTP. Dos escenarios:
 *
 *   - AP propio del nodo: http://192.168.4.1
 *   - LAN, si el nodo ya esta en WiFi cliente: su IP o su nombre mDNS
 *
 * HTTP no tiene conexion persistente, asi que `open()` no hace nada y una
 * sesion caida solo se nota al fallar la siguiente peticion. Eso es una
 * ventaja en campo: un corte de WiFi de dos segundos no tira la pantalla.
 */
class HttpTransport(baseUrl: String) : Transport {

    /** Normalizado a "http://host[:puerto]" sin barra final. */
    val base: String = normalize(baseUrl)

    override val kind = TransportKind.WIFI
    override val label: String
        get() = "WiFi · " + base.removePrefix("http://")
    override var session: String? = null

    private val client = OkHttpClient.Builder()
        // Tiempos cortos en la conexion y generosos en la lectura: si el nodo
        // no esta, quiero saberlo en 4 s; si esta pero anda ocupado con una
        // consulta ISAPI, puede tardar varios segundos en contestar.
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    override suspend fun open() {
        // Nada que abrir. La primera peticion ya dira si el nodo esta ahi.
    }

    override suspend fun request(json: String): String = withContext(Dispatchers.IO) {
        val builder = Request.Builder()
            .url("$base/rpc")
            .post(json.toRequestBody(JSON_TYPE))
        session?.let { builder.header("X-RCR-Session", it) }

        client.newCall(builder.build()).execute().use { res ->
            val body = res.body?.string().orEmpty()
            // El contrato dice 200 incluso con ok:false. Un 4xx/5xx con cuerpo
            // JSON tambien se deja pasar: el que sabe interpretar `err` es
            // NodeSession, no el transporte.
            if (body.isEmpty()) {
                throw IOException("el nodo respondio ${res.code} sin cuerpo")
            }
            body
        }
    }

    override fun close() {
        session = null
        client.dispatcher.cancelAll()
    }

    companion object {
        private val JSON_TYPE = "application/json; charset=utf-8".toMediaType()

        /** IP del nodo cuando levanta su propio punto de acceso. */
        const val SOFTAP_IP = "192.168.4.1"

        fun normalize(input: String): String {
            var s = input.trim().removeSuffix("/")
            if (s.isEmpty()) s = SOFTAP_IP
            if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://$s"
            return s
        }
    }
}
