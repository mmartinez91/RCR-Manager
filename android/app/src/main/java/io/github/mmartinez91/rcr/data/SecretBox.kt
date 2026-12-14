package io.github.mmartinez91.rcr.data

import android.annotation.SuppressLint
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Cajon para los secretos de la app: las claves de emparejamiento de cada nodo
 * y el token de la plataforma.
 *
 * Cifrado con AES-256-GCM y una clave que vive en el llavero del sistema
 * (AndroidKeyStore), no en el fichero. Diferencia practica: si alguien saca la
 * copia de seguridad del movil o lee el directorio de la app con un root, se
 * lleva un cubo de bytes cifrados en lugar de las claves de los seis nodos.
 * La clave AES no sale nunca del hardware seguro del telefono.
 *
 * Se implementa a mano en lugar de usar androidx.security:security-crypto
 * porque esa biblioteca lleva anos en alfa y es una dependencia mas que
 * mantener, para unas setenta lineas de JCA estandar.
 *
 * Lo que esto NO protege: un movil desbloqueado en manos ajenas. Contra eso
 * lo unico que sirve es que las claves sean derivadas y por nodo, y eso ya lo
 * resuelve el diseno del protocolo (docs/config-link.md, seccion 4.2).
 */
class SecretBox(context: Context) {

    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private val key: SecretKey by lazy {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey ?: generate()
    }

    private fun generate(): SecretKey {
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(
                ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                // Sin exigir desbloqueo por huella: el tecnico usa esto con
                // guantes, en un poste, y una app que pide biometria en cada
                // lectura acaba con el codigo apuntado en un papel.
                .setUserAuthenticationRequired(false)
                .build()
        )
        return gen.generateKey()
    }

    /**
     * El llavero del sistema no responde.
     *
     * Se distingue a proposito de "no hay secreto guardado", porque el remedio
     * es el contrario: si el llavero esta caido lo que hay que hacer es
     * reiniciar el movil, NO reemparejar los nodos. Sin esta distincion la app
     * mandaba al tecnico a teclear otra vez seis codigos de 32 caracteres para
     * arreglar algo que no tenia nada que ver.
     */
    @Volatile
    var keystoreUnavailable: Boolean = false
        private set

    /**
     * Acceso a la clave que nunca lanza.
     *
     * El `by lazy` de arriba abre el AndroidKeyStore y, si no existe, genera la
     * clave: cualquiera de esas dos cosas puede fallar por causas ajenas al
     * dato guardado. Y `lazy` no memoriza la excepcion, asi que cada intento
     * vuelve a probar. Envolverlo aqui evita que ese fallo se propague hasta el
     * arranque del ViewModel, que no lo captura.
     */
    private fun keyOrNull(): SecretKey? = try {
        key
    } catch (e: GeneralSecurityException) {
        onKeystoreDown(e)
        null
    } catch (e: ProviderException) {
        onKeystoreDown(e)
        null
    } catch (e: java.io.IOException) {
        onKeystoreDown(e)
        null
    }

    private fun onKeystoreDown(e: Throwable) {
        keystoreUnavailable = true
        Log.e(TAG, "el llavero del sistema no responde", e)
    }

    /**
     * false si no se pudo guardar. El llamante debe decirlo, no callarlo.
     *
     * commit() y no apply(), y por eso el aviso de lint esta silenciado: quien
     * empareja lee la clave en la linea siguiente y necesita saber AHORA si se
     * escribio. apply() es asincrono y devuelve Unit: con el llavero caido
     * dejaria un nodo en la lista sin clave, que no conecta nunca y no hay
     * forma de entender por que.
     */
    @SuppressLint("ApplySharedPref")
    fun put(name: String, value: ByteArray): Boolean {
        val k = keyOrNull() ?: return false
        return try {
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.ENCRYPT_MODE, k)
            val iv = cipher.iv
            val ct = cipher.doFinal(value)
            val blob = ByteArray(1 + iv.size + ct.size)
            blob[0] = iv.size.toByte()
            iv.copyInto(blob, 1)
            ct.copyInto(blob, 1 + iv.size)
            prefs.edit()
                .putString(name, Base64.encodeToString(blob, Base64.NO_WRAP))
                .commit()
        } catch (e: GeneralSecurityException) {
            onKeystoreDown(e)
            false
        } catch (e: ProviderException) {
            onKeystoreDown(e)
            false
        }
    }

    /**
     * Devuelve null tanto si no hay nada guardado como si no se pudo leer, pero
     * SOLO borra cuando el fallo es atribuible al dato o a una clave que ya no
     * volvera. Un error transitorio del llavero no puede costar el
     * emparejamiento de un nodo: es un dato que solo se recupera subiendose
     * otra vez al poste.
     */
    fun get(name: String): ByteArray? {
        val stored = prefs.getString(name, null) ?: return null
        val k = keyOrNull() ?: return null

        val blob = try {
            Base64.decode(stored, Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            return dropCorrupt(name, "base64 invalido", e)
        }
        if (blob.size < 3) return dropCorrupt(name, "blob truncado", null)
        val ivLen = blob[0].toInt()
        // Se borra tambien aqui: si no, has() seguiria diciendo "emparejado"
        // mientras get() devuelve null para siempre, y el nodo aparece en la
        // lista pero no conecta nunca.
        if (ivLen <= 0 || ivLen >= blob.size - 1) {
            return dropCorrupt(name, "longitud de IV imposible ($ivLen)", null)
        }

        return try {
            val iv = blob.copyOfRange(1, 1 + ivLen)
            val ct = blob.copyOfRange(1 + ivLen, blob.size)
            val cipher = Cipher.getInstance(TRANSFORM)
            cipher.init(Cipher.DECRYPT_MODE, k, GCMParameterSpec(TAG_BITS, iv))
            cipher.doFinal(ct)
        } catch (e: AEADBadTagException) {
            // No autentica con la clave actual: el usuario cambio la huella o
            // restauro el movil desde otro. El dato ya no volvera.
            dropCorrupt(name, "no descifra con la clave actual", e)
        } catch (e: KeyPermanentlyInvalidatedException) {
            dropCorrupt(name, "la clave del llavero ya no existe", e)
        } catch (e: GeneralSecurityException) {
            onKeystoreDown(e)
            null
        } catch (e: ProviderException) {
            onKeystoreDown(e)
            null
        }
    }

    private fun dropCorrupt(name: String, why: String, e: Throwable?): ByteArray? {
        Log.w(TAG, "secreto '$name' inservible ($why): se descarta", e)
        remove(name)
        return null
    }

    // Igual que en put(): borrar un secreto tiene que estar hecho al volver,
    // porque justo despues se consulta has() para decidir que se pinta.
    @SuppressLint("ApplySharedPref")
    fun remove(name: String) = prefs.edit().remove(name).commit()

    fun has(name: String): Boolean = prefs.contains(name)

    fun putString(name: String, value: String): Boolean = put(name, value.toByteArray())

    fun getString(name: String): String? = get(name)?.toString(Charsets.UTF_8)

    companion object {
        private const val TAG = "SecretBox"
        private const val PREFS = "rcr_secrets"
        private const val KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "rcr_secretbox_v1"
        private const val TRANSFORM = "AES/GCM/NoPadding"
        private const val TAG_BITS = 128

        /** Nombre de la clave de configuracion de un nodo. */
        fun nodeKeyName(nodeId: Int) = "nodekey:$nodeId"

        /**
         * La frase de paso de una red.
         *
         * Es el secreto de mas valor que guarda la app: de el sale la clave de
         * la malla y, con ella, el codigo de emparejamiento de CUALQUIER nodo
         * de esa red. Las claves por nodo solo abren un nodo; esta abre la red
         * entera. Ver el comentario de NodeStore sobre por que se guarda.
         */
        fun netPassName(netId: String) = "netpass:$netId"

        const val PLATFORM_TOKEN = "platform:token"
        const val PLATFORM_PASSWORD = "platform:password"
    }
}
