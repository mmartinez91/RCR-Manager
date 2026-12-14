package io.github.mmartinez91.rcr.core

import org.json.JSONObject

/**
 * El alta de una placa virgen: convertir hierro recien flasheado en un nodo.
 *
 * Espejo de `op:"enroll"` del firmware (src/config_link.cpp) y de
 * `SettingsStore::enroll` (src/settings.cpp). Todo lo que hay aqui esta
 * copiado de ahi, no inferido.
 *
 * POR QUE SE VALIDA EN EL MOVIL SI EL NODO YA VALIDA
 * Porque el nodo contesta un unico `err:"invalid"` sin decir QUE campo falla.
 * Con seis placas, guantes y sol, "el nodo rechazo los datos del alta" no es
 * una respuesta: hay que decir cual de los cinco campos y por que. Y el alta
 * es irreversible desde el movil, asi que un dato malo se corrige subiendo
 * otra vez al poste con un cable.
 */

/**
 * El codigo que la placa virgen ensena en su pantalla.
 *
 * Formato del firmware: ocho bytes aleatorios como cuatro grupos de cuatro
 * hexadecimales en MAYUSCULAS separados por guiones, 19 caracteres
 * (src/settings.cpp:162). Se genera una vez y sobrevive a los reinicios, para
 * que el tecnico pueda leerlo con calma.
 *
 * La comparacion del nodo es byte a byte SIN normalizar
 * (src/config_link.cpp:842-845): hay que enviarlo exactamente asi, en
 * mayusculas y con los guiones. De ahi que `format` no sea cosmetica.
 */
object EnrollCode {
    const val LENGTH = 19
    private const val HEX_DIGITS = 16

    /** Normaliza lo que se teclea al formato exacto que espera el nodo. */
    fun format(raw: String): String {
        val clean = raw.filter { it.isDigit() || it.uppercaseChar() in 'A'..'F' }
            .uppercase()
            .take(HEX_DIGITS)
        return (clean.indices step 4)
            .joinToString("-") { clean.substring(it, minOf(it + 4, clean.length)) }
    }

    /** true cuando ya tiene los 16 digitos y se puede enviar. */
    fun complete(code: String): Boolean =
        code.length == LENGTH && code.count { it == '-' } == 3 &&
            code.filter { it != '-' }.all { it.isDigit() || it in 'A'..'F' }
}

/** Un campo rechazado, con el motivo en el idioma del tecnico. */
data class EnrollProblem(val campo: String, val porQue: String)

/**
 * Lo que se manda en `op:"enroll"`.
 *
 * `passphrase` no se guarda en ningun sitio: viaja en esta estructura, se usa
 * y se descarta. Ver docs/config-link.md §9.2.
 */
data class EnrollRequest(
    val code: String,
    val netName: String,
    val passphrase: String,
    val nodeId: Int,
    val role: Role,
    val cameras: Int,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("op", "enroll")
        .put("code", code)
        .put("netName", netName)
        .put("passphrase", passphrase)
        .put("nodeId", nodeId)
        .put("role", role.code)
        .put("cameras", cameras)

    /**
     * Las mismas reglas que aplica el firmware, con el motivo desglosado.
     * Lista vacia = se puede enviar.
     */
    fun validate(): List<EnrollProblem> {
        val malos = mutableListOf<EnrollProblem>()

        if (!EnrollCode.complete(code)) {
            malos += EnrollProblem(
                "codigo de alta",
                "son 16 digitos hexadecimales, como los ensena la pantalla del nodo",
            )
        }
        // src/settings.cpp: nodeId < 1 || nodeId >= 0xFFFF -> false
        if (nodeId !in 1..65534) {
            malos += EnrollProblem("ID del nodo", "tiene que estar entre 1 y 65534")
        }
        // role != CAMERA && != REPEATER && != ROUTER -> false
        if (!role.usable) {
            malos += EnrollProblem("rol", "hay que elegir camara, repetidor o router")
        }
        if (cameras !in 0..MAX_CAMERAS) {
            malos += EnrollProblem("camaras", "de 0 a $MAX_CAMERAS")
        }
        // role == ROLE_CAMERA && cameras == 0 -> false. El motivo esta escrito
        // en el firmware y merece repetirse aqui, porque parece una tonteria y
        // no lo es.
        if (role == Role.CAMERA && cameras == 0) {
            malos += EnrollProblem(
                "camaras",
                "un nodo camara con 0 camaras enviaria mascara 0, que es lo mismo " +
                    "que envia un repetidor y lo mismo que una camara con las cuatro " +
                    "caidas: la central no podria distinguirlos",
            )
        }
        malos += textProblems("nombre de red", netName, 1, 16)
        malos += textProblems("frase de paso", passphrase, 8, 63)
        return malos
    }

    private fun textProblems(
        campo: String,
        valor: String,
        min: Int,
        max: Int,
    ): List<EnrollProblem> {
        val out = mutableListOf<EnrollProblem>()
        if (valor.length !in min..max) {
            out += EnrollProblem(campo, "de $min a $max caracteres (ahora ${valor.length})")
        }
        // El firmware exige ASCII imprimible en los dos, y el motivo no es
        // purismo: con acentos, el teclado de Android puede entregar la misma
        // palabra en NFC o en NFD, sus bytes UTF-8 son distintos y PBKDF2
        // daria DOS claves distintas para lo que el tecnico ve como la misma
        // frase. El sintoma seria un nodo que no entra en la red.
        val raros = valor.filter { it.code !in 0x20..0x7E }
        if (raros.isNotEmpty()) {
            out += EnrollProblem(
                campo,
                "sin acentos, enes ni simbolos raros (quita: ${raros.toSet().joinToString("")})",
            )
        }
        return out
    }

    companion object {
        const val MAX_CAMERAS = 4

        /** Filtro para los campos de texto: deja escribir solo lo valido. */
        fun sanitize(raw: String, max: Int): String =
            raw.filter { it.code in 0x20..0x7E }.take(max)
    }
}

/**
 * Lo que devuelve el nodo tras un alta correcta.
 *
 * `pairingCode` es lo unico que importa: el nodo SE REINICIA justo despues de
 * contestar (`g_rebootPending`), y sin ese codigo el nodo solo se recupera por
 * el puerto serie o con otro reset de fabrica. Hay que guardarlo antes de
 * ensenarselo a nadie.
 */
data class EnrollResult(
    val nodeId: Int,
    val role: Role,
    val netId: String,
    val pairingCode: String,
    val warning: String,
) {
    companion object {
        fun from(o: JSONObject) = EnrollResult(
            nodeId = o.optInt("id"),
            role = Role.of(o.optInt("role", 255)),
            netId = o.optString("netId", ""),
            pairingCode = o.optString("pairingCode", ""),
            warning = o.optString("warning", ""),
        )
    }
}
