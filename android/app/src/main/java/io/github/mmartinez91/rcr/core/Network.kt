package io.github.mmartinez91.rcr.core

import org.json.JSONObject
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

/**
 * La RED de malla como objeto de primera clase: se crea una vez y se vuelca en
 * tantas placas vírgenes como haga falta.
 *
 * POR QUÉ NO SE TECLEA LA FRASE EN CADA PLACA
 * La clave de la malla es `PBKDF2(frase, "RCR-MESH:" || nombre)`. Dos placas
 * con frases que difieren en un carácter obtienen DOS CLAVES DISTINTAS, y el
 * síntoma no es un error: cada placa arranca, enciende su radio, transmite
 * feliz y **no oye a ninguna otra**. El MIC de las tramas ajenas no le cuadra,
 * así que las descarta como ruido. Un instalador ve seis nodos encendidos, con
 * batería y con GPS, y una central que no recibe ninguna alarma. Ese fallo se
 * paga subiendo otra vez a seis postes.
 *
 * Teclear la frase UNA VEZ y derivarla seis elimina esa clase de fallo entera,
 * no la hace menos probable.
 */

/** Derivación de la clave de malla. Espejo de `SettingsStore::deriveMeshKey`. */
object MeshKey {
    const val NAME_MIN = 1
    const val NAME_MAX = 16
    const val PASS_MIN = 8
    const val PASS_MAX = 63
    private const val ITERATIONS = 10000
    private const val KEY_BITS = 128
    private const val SALT_PREFIX = "RCR-MESH:"

    /**
     * PBKDF2-HMAC-SHA256(frase, "RCR-MESH:" || nombre, 10000, 16 bytes).
     *
     * Diez mil iteraciones no es una cifra elegida por gusto: es lo que hace
     * el firmware, y cualquier otra da una clave distinta.
     */
    fun derive(netName: String, passphrase: String): ByteArray {
        require(problems(netName, passphrase).isEmpty()) { "red no válida" }
        val salt = (SALT_PREFIX + netName).toByteArray(Charsets.US_ASCII)
        val spec = PBEKeySpec(passphrase.toCharArray(), salt, ITERATIONS, KEY_BITS)
        val f = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        return try {
            f.generateSecret(spec).encoded
        } finally {
            spec.clearPassword()
        }
    }

    /**
     * Huella de 4 hex de la red: `CMAC(clave, "RCR-NETID")[0..1]`.
     *
     * Identifica la red sin revelar nada de la clave, así que es lo que se
     * puede escribir en una etiqueta, en un informe o en la plataforma.
     */
    fun fingerprint(meshKey: ByteArray): String =
        Hex.encode(Cmac.mac(meshKey, "RCR-NETID".toByteArray())).take(4)

    /** Los mismos límites que el firmware, con el motivo desglosado. */
    fun problems(netName: String, passphrase: String): List<EnrollProblem> {
        val out = mutableListOf<EnrollProblem>()
        if (netName.length !in NAME_MIN..NAME_MAX) {
            out += EnrollProblem(
                "nombre de red",
                "de $NAME_MIN a $NAME_MAX caracteres (ahora ${netName.length})",
            )
        }
        if (passphrase.length !in PASS_MIN..PASS_MAX) {
            out += EnrollProblem(
                "frase de paso",
                "de $PASS_MIN a $PASS_MAX caracteres (ahora ${passphrase.length})",
            )
        }
        out += ascii("nombre de red", netName)
        out += ascii("frase de paso", passphrase)
        return out
    }

    private fun ascii(campo: String, valor: String): List<EnrollProblem> {
        val raros = valor.filter { it.code !in 0x20..0x7E }.toSet()
        if (raros.isEmpty()) return emptyList()
        // Ver el comentario de EnrollRequest: NFC/NFD daría dos claves para lo
        // que el técnico ve como la misma frase.
        return listOf(
            EnrollProblem(
                campo,
                "sin acentos, eñes ni símbolos raros (quita: ${raros.joinToString("")})",
            ),
        )
    }
}

/**
 * Una red creada en este móvil, lista para volcarse en placas vírgenes.
 *
 * La FRASE DE PASO no está aquí: vive en el llavero del sistema, cifrada
 * (ver [io.github.mmartinez91.rcr.data.NetworkStore]). Este objeto se puede
 * volcar en un registro o en una copia de seguridad sin comprometer la red.
 *
 * `netId` sí está, y es a propósito: es la huella, no la clave. Sirve para
 * decirle al técnico "este nodo está en la red 7F3A y tú estás desplegando la
 * A19C", que es la diferencia entre un diagnóstico y un encogimiento de
 * hombros.
 */
data class NetworkProfile(
    val id: String,
    val netName: String,
    val netId: String,
    val createdAt: Long = System.currentTimeMillis(),
    /** Tenant del SaaS al que pertenece, si se creó con sesión abierta. */
    val tenant: String = "",
    /** Nombre legible del tenant, para no enseñar un slug al técnico. */
    val tenantName: String = "",
    /** IDs ya asignados en esta red. Evita dar el mismo dos veces. */
    val usedIds: List<Int> = emptyList(),
    /** true en cuanto la frase está guardada en el servidor. */
    val escrowed: Boolean = false,
) {
    /**
     * El siguiente ID libre.
     *
     * Dos nodos con el mismo ID es un fallo que no se ve: los dos contestan al
     * mismo destino, la central recibe telemetría alternada de dos postes como
     * si fuera uno, y el mapa muestra un nodo que se teletransporta.
     */
    val nextFreeId: Int
        get() = (1..MAX_NODE_ID).firstOrNull { it !in usedIds } ?: 1

    val deployedCount: Int get() = usedIds.size

    fun withId(nodeId: Int) = copy(usedIds = (usedIds + nodeId).distinct().sorted())

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("netName", netName)
        .put("netId", netId)
        .put("createdAt", createdAt)
        .put("tenant", tenant)
        .put("tenantName", tenantName)
        .put("usedIds", usedIds.joinToString(","))
        .put("escrowed", escrowed)

    companion object {
        const val MAX_NODE_ID = 65534

        fun from(o: JSONObject) = NetworkProfile(
            id = o.optString("id"),
            netName = o.optString("netName"),
            netId = o.optString("netId"),
            createdAt = o.optLong("createdAt"),
            tenant = o.optString("tenant"),
            tenantName = o.optString("tenantName"),
            usedIds = o.optString("usedIds").split(",")
                .mapNotNull { it.trim().toIntOrNull() },
            escrowed = o.optBoolean("escrowed"),
        )

        /**
         * Identificador local. Lleva la huella dentro para que dos redes con
         * el mismo nombre y frases distintas no se pisen: pasa cuando alguien
         * repite el nombre del cliente y cambia la contraseña.
         */
        fun idFor(netName: String, netId: String): String =
            netName.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-') +
                "-" + netId.lowercase()
    }
}
