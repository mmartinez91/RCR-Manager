package io.github.mmartinez91.rcr.core

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import android.annotation.SuppressLint
import javax.crypto.Cipher
import javax.crypto.spec.SecretKeySpec

/**
 * Criptografia del emparejamiento. Ver docs/config-link.md, seccion 4.
 *
 * La implementación debe dar el mismo resultado que el firmware en C
 * (`src/mesh_crypto.cpp`) y los vectores del RFC 4493.
 *
 * AES-CMAC se implementa a mano sobre AES-ECB de un bloque porque el JCA de
 * Android no expone CMAC: hay "AESCMAC" en algunos proveedores, pero no en
 * todos los fabricantes, y descubrirlo en campo con un movil concreto no es
 * plan. Cuarenta lineas de RFC 4493 son mas predecibles que un Mac que puede
 * no existir en el dispositivo del tecnico.
 */
object Cmac {

    /**
     * AES-CMAC-128 completo (16 bytes). RFC 4493.
     *
     * El aviso de lint por "AES/ECB" esta silenciado con motivo: aqui ECB no
     * es un modo de cifrado de datos, es la PRIMITIVA de bloque sobre la que
     * el RFC 4493 construye el MAC. El encadenado lo hace el propio algoritmo
     * (el XOR con el bloque anterior, las subclaves K1/K2). Sustituirlo por
     * CBC o GCM no daria un CMAC: daria otra cosa, y el nodo la rechazaria.
     */
    @SuppressLint("GetInstance")
    fun mac(key: ByteArray, msg: ByteArray): ByteArray {
        require(key.size == 16) { "la clave AES son 16 bytes" }
        val aes = Cipher.getInstance("AES/ECB/NoPadding")
        aes.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"))

        // Subclaves K1 y K2 a partir de L = AES(key, 0^128)
        val l = aes.doFinal(ByteArray(16))
        val k1 = dbl(l)
        val k2 = dbl(k1)

        val blocks = if (msg.isEmpty()) 1 else (msg.size + 15) / 16
        val lastIsComplete = msg.isNotEmpty() && msg.size % 16 == 0

        var x = ByteArray(16)
        for (i in 0 until blocks - 1) {
            x = aes.doFinal(xor(x, msg, i * 16, 16))
        }

        val lastOff = (blocks - 1) * 16
        val last = if (lastIsComplete) {
            xor(k1, msg, lastOff, 16)
        } else {
            xor(k2, pad(msg, lastOff, msg.size - lastOff), 0, 16)
        }
        return aes.doFinal(xor(x, last, 0, 16))
    }

    /**
     * configKey = AES-CMAC(networkKey, "RCR-CFG" || nodeId little-endian)
     *
     * Solo la usa quien tenga la clave de la malla: el flasher al provisionar
     * y el propio nodo. La app NUNCA ve la clave de la malla; recibe ya el
     * resultado de esto como codigo de emparejamiento. Esta aqui para poder
     * verificar la derivacion en pruebas.
     */
    fun deriveConfigKey(networkKey: ByteArray, nodeId: Int): ByteArray {
        require(nodeId in 1..0xFFFE) { "nodeId fuera de rango" }
        val msg = ByteArray(9)
        "RCR-CFG".toByteArray(Charsets.US_ASCII).copyInto(msg)
        msg[7] = (nodeId and 0xFF).toByte()
        msg[8] = ((nodeId shr 8) and 0xFF).toByte()
        return mac(networkKey, msg)
    }

    /**
     * proof = primeros 8 bytes de AES-CMAC(configKey, "RCR-AUTH" || chal)
     *
     * Se firman los BYTES del reto, no el texto hexadecimal con el que viaja.
     * Es el fallo mas facil al portar esto a otro lenguaje y da un error de
     * autenticacion que parece un codigo mal teclado.
     */
    fun authProof(configKey: ByteArray, challenge: ByteArray): ByteArray {
        require(challenge.size == 8) { "el reto son 8 bytes" }
        val msg = ByteArray(16)
        "RCR-AUTH".toByteArray(Charsets.US_ASCII).copyInto(msg)
        challenge.copyInto(msg, 8)
        return mac(configKey, msg).copyOf(8)
    }

    // --- interna ---------------------------------------------------------

    /** Desplazamiento a la izquierda de 128 bits con reduccion por 0x87. */
    private fun dbl(input: ByteArray): ByteArray {
        val out = ByteArray(16)
        var carry = 0
        for (i in 15 downTo 0) {
            val v = (input[i].toInt() and 0xFF)
            out[i] = (((v shl 1) or carry) and 0xFF).toByte()
            carry = v ushr 7
        }
        if ((input[0].toInt() and 0x80) != 0) {
            out[15] = (out[15].toInt() xor 0x87).toByte()
        }
        return out
    }

    private fun xor(a: ByteArray, b: ByteArray, bOff: Int, len: Int): ByteArray {
        val out = ByteArray(len)
        for (i in 0 until len) out[i] = (a[i].toInt() xor b[bOff + i].toInt()).toByte()
        return out
    }

    /** 10^i padding del RFC: el byte 0x80 y ceros hasta 16. */
    private fun pad(src: ByteArray, off: Int, len: Int): ByteArray {
        val out = ByteArray(16)
        src.copyInto(out, 0, off, off + len)
        out[len] = 0x80.toByte()
        return out
    }
}

/**
 * Codigo de emparejamiento: los 16 bytes de configKey en 32 caracteres
 * hexadecimales, en grupos de cuatro.
 *
 *     1A2B-3C4D-5E6F-7081-92A3-B4C5-D6E7-F809
 *
 * Se teclea una vez por nodo. Al leer se acepta cualquier separador y
 * minusculas: quien lo copia del OLED de un poste con guantes no debe pelearse
 * con el formato.
 */
object PairingCode {

    fun format(key: ByteArray): String {
        val hex = Hex.encode(key)
        return (0 until hex.length step 4)
            .joinToString("-") { hex.substring(it, it + 4) }
    }

    /** Devuelve los 16 bytes, o null si el texto no es un codigo valido. */
    fun parse(text: String): ByteArray? {
        val clean = text.filter { it.isDigit() || it.uppercaseChar() in 'A'..'F' }
        if (clean.length != 32) return null
        // Un codigo CMAC real casi siempre contiene letras A-F. Rechazar un
        // valor compuesto solo por cifras evita aceptar accidentalmente el
        // ID del nodo, que el campo numerico de la pantalla puede haber
        // truncado desde el codigo hexadecimal y convertir en algo como
        // 62627. El error debe aparecer aqui, no despues del auth.
        if (clean.none { it.uppercaseChar() in 'A'..'F' }) return null
        return Hex.decode(clean)
    }

    /**
     * Para el campo de entrada: solo los 32 hex, sin separadores. Los guiones
     * los pinta [groupedTransformation]; si se metieran en el texto, Compose
     * no moveria el cursor al crecer y lo tecleado despues de cada guion
     * acabaria descolocado (pasaba con teclado y con pegado por partes).
     */
    fun clean(raw: String): String =
        raw.filter { it.isDigit() || it.uppercaseChar() in 'A'..'F' }
            .uppercase().take(32)

    /** Agrupa de 4 en 4 al pintar, sin tocar el texto ni el cursor. */
    val groupedTransformation = VisualTransformation { text ->
        val raw = text.text
        val shown = (raw.indices step 4)
            .joinToString("-") { raw.substring(it, minOf(it + 4, raw.length)) }
        TransformedText(
            AnnotatedString(shown),
            object : OffsetMapping {
                // Cada grupo completo anterior al cursor anade un guion,
                // salvo el del final, que aun no se ha pintado.
                override fun originalToTransformed(offset: Int): Int =
                    offset + if (offset == 0) 0 else minOf((offset - 1) / 4, (raw.length - 1) / 4)
                override fun transformedToOriginal(offset: Int): Int =
                    (offset - offset / 5).coerceIn(0, raw.length)
            },
        )
    }
}

object Hex {
    private const val DIGITS = "0123456789ABCDEF"

    fun encode(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append(DIGITS[v shr 4]).append(DIGITS[v and 0x0F])
        }
        return sb.toString()
    }

    /** null si la cadena no es hexadecimal de longitud par. */
    fun decode(hex: String): ByteArray? {
        if (hex.length % 2 != 0) return null
        val out = ByteArray(hex.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(hex[i * 2], 16)
            val lo = Character.digit(hex[i * 2 + 1], 16)
            if (hi < 0 || lo < 0) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }
}
