package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import io.github.mmartinez91.rcr.core.Provisioning
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.CollapsibleCard
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel
import org.json.JSONObject

@Composable
internal fun ProvisioningTab(prov: Provisioning?, vm: AppViewModel) {
    val p = prov ?: Provisioning()

    var ssid by remember(p) { mutableStateOf(p.ssid) }
    var pass by remember(p) { mutableStateOf("") }
    var apPass by remember(p) { mutableStateOf("") }
    var ssid2 by remember(p) { mutableStateOf(p.ssid2) }
    var pass2 by remember(p) { mutableStateOf("") }
    var token by remember(p) { mutableStateOf("") }
    var postUrl by remember(p) { mutableStateOf(p.httpPostUrl) }
    var httpCaPem by remember(p) { mutableStateOf("") }
    var camHost by remember(p) { mutableStateOf(p.camHost.firstOrNull().orEmpty()) }
    var camUser by remember(p) { mutableStateOf(p.camUser) }
    var camPass by remember(p) { mutableStateOf("") }

    ScreenList(hasFab = false) {
        item {
            SectionCard(
                title = "Secretos",
                subtitle = "Se escriben pero no se leen. El nodo devuelve solo si están " +
                    "puestos o no: el enlace de configuración no es un canal para sacar " +
                    "credenciales de un poste al que alguien se haya subido.",
            ) {
                // prov NULO no es prov VACIO. `p` cae a Provisioning() por
                // defecto, donde los cinco *Set son false, y entonces las filas
                // afirmaban "vacia" con la autoridad de un dato leido del nodo.
                // En un router que si las tiene puestas, eso manda a reescribir
                // credenciales que no habia que tocar, o a buscar la averia
                // donde no esta.
                if (prov == null) {
                    NoticeCard(
                        title = "El nodo no ha devuelto la provisión",
                        body = "No se sabe que secretos tiene puestos: esto NO quiere " +
                            "decir que estén vacios. Prueba a releer desde la pestana " +
                            "Estado antes de reescribir nada.",
                        severity = Severity.WARN,
                    )
                    return@SectionCard
                }
                // OK cuando esta puesto, neutro cuando no: "vacia" es legitimo
                // en varios de estos campos (un nodo que no levanta AP no
                // necesita clave de AP), asi que no se pinta como problema.
                SecretRow("Clave WiFi", p.passSet)
                SecretRow("Clave del AP propio", p.apPassSet)
                SecretRow("Token de ingesta", p.ingestTokenSet)
                SecretRow("CA HTTPS", p.httpCaSet)
                SecretRow("Clave de la cámara", p.camPassSet)
            }
        }

        // "provisionado" o "compilacion": es lo que hay que saber antes de
        // mover un nodo a otra plataforma, y no antes. Plegado.
        if (p.source.isNotEmpty()) {
            item {
                CollapsibleCard(
                    title = "De donde salio cada campo",
                    subtitle = "Compilacion o provisionado. Importa al mover el nodo a " +
                        "otra plataforma.",
                ) {
                    p.source.forEach { (campo, origen) ->
                        DataRow(label = campo, value = origen)
                    }
                }
            }
        }

        item {
            SectionCard(
                title = "WiFi del nodo",
                subtitle = "Cambiar el SSID exige reiniciar el nodo para que tome efecto.",
            ) {
                TextInput("SSID", ssid, { ssid = it.take(32) })
                TextInput("Clave WiFi", pass, { pass = it },
                    hint = "Dejar vacío para no cambiarla")
                TextInput("Clave del AP propio", apPass, { apPass = it },
                    hint = "Mínimo 8 caracteres: el ESP32 no levanta el AP con menos",
                    isError = apPass.isNotEmpty() && apPass.length < 8)
                ThinDivider()
                TextInput("SSID de respaldo", ssid2, { ssid2 = it.take(32) })
                TextInput("Clave de respaldo", pass2, { pass2 = it },
                    hint = "Dejar vacío para no cambiarla")
            }
        }
        item {
            SectionCard(
                title = "Salida a la plataforma",
                subtitle = "Solo HTTPS con una CA de confianza. MQTT sin TLS está deshabilitado.",
            ) {
                TextInput("URL de ingesta", postUrl, { postUrl = it },
                    hint = "Debe empezar por https://",
                    keyboard = KeyboardType.Uri, mono = true,
                    isError = postUrl.isNotEmpty() && !postUrl.startsWith("https://"))
                TextInput("Token de ingesta", token, { token = it },
                    hint = "Debe coincidir con INGEST_TOKEN de platform/.env")
                TextInput(
                    "CA raíz PEM",
                    httpCaPem,
                    { httpCaPem = it.take(2048) },
                    hint = "Pega BEGIN CERTIFICATE...END CERTIFICATE; vacío = no cambiar",
                    mono = true,
                    singleLine = false,
                    isError = httpCaPem.isNotEmpty() &&
                        (!httpCaPem.startsWith("-----BEGIN CERTIFICATE-----") ||
                            !httpCaPem.contains("-----END CERTIFICATE-----")),
                )
            }
        }
        item {
            SectionCard(
                title = "Cámara térmica",
                subtitle = "Solo lo usan los nodos cámara. Conviene un usuario de solo " +
                    "lectura en la cámara, no admin.",
            ) {
                TextInput("IP de la cámara 1", camHost, { camHost = it },
                    keyboard = KeyboardType.Uri, mono = true)
                TextInput("Usuario", camUser, { camUser = it })
                TextInput("Clave", camPass, { camPass = it },
                    hint = "Dejar vacío para no cambiarla")
            }
        }
        item {
            ActionButton(
                text = "Escribir la provisión",
                emphasis = ActionEmphasis.PRIMARY,
                enabled = (apPass.isEmpty() || apPass.length >= 8) &&
                    (postUrl.isEmpty() || postUrl.startsWith("https://")) &&
                    (httpCaPem.isEmpty() ||
                        (httpCaPem.startsWith("-----BEGIN CERTIFICATE-----") &&
                            httpCaPem.contains("-----END CERTIFICATE-----"))),
            ) {
                val f = JSONObject()
                if (pass.isNotEmpty()) f.put("pass", pass)
                if (apPass.isNotEmpty()) f.put("apPass", apPass)
                if (ssid2 != p.ssid2) f.put("ssid2", ssid2)
                if (pass2.isNotEmpty()) f.put("pass2", pass2)
                if (camHost != p.camHost.firstOrNull().orEmpty()) {
                    f.put(
                        "camHost",
                        org.json.JSONArray().put(camHost)
                            .put(p.camHost.getOrElse(1) { "" })
                            .put(p.camHost.getOrElse(2) { "" })
                            .put(p.camHost.getOrElse(3) { "" })
                    )
                }
                if (token.isNotEmpty()) f.put("ingestToken", token)
                if (postUrl != p.httpPostUrl) f.put("httpPostUrl", postUrl)
                if (httpCaPem.isNotEmpty()) f.put("httpCaPem", httpCaPem)
                if (camUser != p.camUser) f.put("camUser", camUser)
                if (camPass.isNotEmpty()) f.put("camPass", camPass)
                // El SSID va en `settings`, no en `prov`: el firmware lo
                // acepta ahi. Antes se mandaba en `prov` y el nodo lo
                // ignoraba en silencio, asi que la pantalla decia
                // "0 aplicados" sin explicar por que.
                //
                // Y va en la MISMA llamada que la provision, no en una previa:
                // dos operaciones seguidas desde el mismo onClick hacian que la
                // segunda se perdiera entera (ver saveProvisioning).
                val ajustes = JSONObject()
                if (ssid != p.ssid) ajustes.put("ssid", ssid)
                vm.saveProvisioning(f, ajustes)
                pass = ""; apPass = ""; pass2 = ""; token = ""
                httpCaPem = ""; camPass = ""
            }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }
}

/**
 * Fila de secreto: solo dice SI o NO, nunca el valor.
 *
 * Existe como funcion propia para que sea imposible pasarle por error el
 * contenido: el parametro es un Boolean, no un String.
 */
@Composable
private fun SecretRow(label: String, puesto: Boolean) {
    DataRow(
        label = label,
        value = if (puesto) "puesta" else "vacia",
        severity = if (puesto) Severity.OK else Severity.NEUTRAL,
    )
}
