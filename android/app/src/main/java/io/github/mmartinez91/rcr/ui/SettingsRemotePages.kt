package io.github.mmartinez91.rcr.ui

import android.util.Patterns
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.SecureFlagPolicy
import io.github.mmartinez91.rcr.platform.PlatformClient.SettingsAction
import io.github.mmartinez91.rcr.platform.PlatformClient.SettingsArea
import io.github.mmartinez91.rcr.platform.PlatformRole
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.ConfirmSpec
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState
import org.json.JSONArray
import org.json.JSONObject

internal fun JSONObject.rows(key: String): List<JSONObject> {
    val array = optJSONArray(key) ?: return emptyList()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it) }
}

@Composable
internal fun SettingsSelect(label: String, selected: String, options: List<Pair<String, String>>, onSelect: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Column {
        Text(label)
        OutlinedButton(onClick = { expanded = true }, enabled = options.isNotEmpty(), modifier = Modifier.fillMaxWidth()) {
            Text(options.firstOrNull { it.first == selected }?.second ?: "Selecciona una opción")
        }
        DropdownMenu(expanded, onDismissRequest = { expanded = false }) {
            options.forEach { (value, title) ->
                DropdownMenuItem(text = { Text(title) }, onClick = { onSelect(value); expanded = false })
            }
        }
    }
}

@Composable
internal fun RemoteSettingsScreen(pane: SettingsPane, state: UiState, vm: AppViewModel, onBack: () -> Unit) {
    val area = when (pane) {
        SettingsPane.LORAWAN -> SettingsArea.LORAWAN
        SettingsPane.USERS -> SettingsArea.USERS
        else -> SettingsArea.ALARMS
    }
    val admin = (state.platformSession?.role?.rank ?: 0) >= PlatformRole.ADMIN.rank
    val allowed = state.platformLoggedIn && (area != SettingsArea.USERS || admin)
    var attempted by remember { mutableStateOf(false) }
    LaunchedEffect(allowed, state.busy) {
        if (allowed && !attempted && state.busy == null) {
            attempted = true
            vm.loadSettings(area)
        }
    }
    val data = state.settingsData[area]
    ScreenList(hasFab = false) {
        item("header") { SettingsDetailHeader(pane.title, onBack = onBack) }
        item("session") {
            SectionCard("Cliente", subtitle = state.platformSession?.summary ?: "Inicia sesión para configurar la plataforma.") {
                if (!state.platformLoggedIn) {
                    ActionButton("Iniciar sesión") { vm.returnToLogin() }
                } else if (!allowed) {
                    Text("La gestión de usuarios requiere un administrador del cliente.")
                } else {
                    if (!admin) Text("Puedes consultar la configuración. Para modificarla hace falta un administrador.")
                    ActionButton("Actualizar", enabled = state.busy == null) { vm.loadSettings(area) }
                    if (data == null) Text(if (state.busy != null) "Cargando…" else "Sin datos cargados. Pulsa Actualizar para volver a intentarlo.")
                }
            }
        }
        if (allowed && data != null) {
            when (area) {
                SettingsArea.LORAWAN -> loraWanSettingsItems(data, admin, state.settingsRevision, vm)
                SettingsArea.USERS -> userSettingsItems(data, state, vm)
                SettingsArea.ALARMS -> alarmSettingsItems(data, admin, state.settingsRevision, vm)
            }
        }
    }
}

private fun LazyListScope.loraWanSettingsItems(data: JSONObject, admin: Boolean, revision: Int, vm: AppViewModel) {
    item("scope") {
        SectionCard("Redes LoRaWAN", subtitle = "Registro de redes en la plataforma RCR.") {
            Text("El servidor LoRaWAN externo gestiona los dispositivos, las claves OTAA y la recepción de radio. Estos ajustes guardan la ficha de la red en RCR.")
        }
    }
    val networks = data.rows("networks").filter { it.optString("kind") == "lorawan" && it.isNull("archived_at") }
    if (networks.isEmpty()) item("empty") { Text("No hay redes LoRaWAN en este cliente.") }
    items(networks, key = { "network-${it.optString("slug")}" }) { network ->
        key(revision) { LoRaWanNetworkForm(network, data.rows("sites"), admin, vm) }
    }
    if (admin) item("create") {
        key(revision) { LoRaWanNetworkForm(null, data.rows("sites"), true, vm) }
    }
}

@Composable
private fun LoRaWanNetworkForm(network: JSONObject?, sites: List<JSONObject>, editable: Boolean, vm: AppViewModel) {
    var slug by rememberSaveable { mutableStateOf(network?.optString("slug") ?: "") }
    var name by rememberSaveable { mutableStateOf(network?.optString("name") ?: "") }
    var region by rememberSaveable { mutableStateOf(network?.optString("region") ?: "EU868") }
    var notes by rememberSaveable { mutableStateOf(if (network == null || network.isNull("notes")) "" else network.optString("notes")) }
    var site by rememberSaveable { mutableStateOf(network?.optString("site") ?: "") }
    val activeSites = sites.filter { it.isNull("archived_at") }
    val selectedSite = activeSites.firstOrNull { it.optString("slug") == site }
    SectionCard(network?.optString("name") ?: "Añadir red LoRaWAN") {
        if (editable) {
            TextInput("Identificador de red", slug, { slug = it.take(40) }, enabled = network == null,
                hint = "2–40 letras minúsculas, números o guiones")
            TextInput("Nombre", name, { name = it.take(120) })
            SettingsSelect("Emplazamiento", site, activeSites.map { it.optString("slug") to it.optString("name") }) { site = it }
            if (activeSites.isEmpty()) Text("Crea primero un emplazamiento en la plataforma.")
            TextInput("Región de radio", region, { region = it.take(20) }, hint = "Usa la región configurada en tu servidor LoRaWAN")
            TextInput("Notas", notes, { notes = it.take(500) }, singleLine = false)
            val changed = network == null || name != network.optString("name") || region != network.optString("region") ||
                notes != (if (network.isNull("notes")) "" else network.optString("notes")) || site != network.optString("site")
            ActionButton(if (network == null) "Crear red" else "Guardar red",
                enabled = changed && slug.matches(Regex("[a-z0-9][a-z0-9-]{0,38}[a-z0-9]")) && name.isNotBlank() && region.isNotBlank() && selectedSite != null) {
                val body = JSONObject().put("name", name.trim()).put("region", region.trim()).put("notes", notes.trim())
                if (network == null) body.put("slug", slug).put("kind", "lorawan").put("site", site)
                else body.put("siteId", selectedSite!!.optString("id"))
                vm.updatePlatformSettings(if (network == null) SettingsAction.CREATE_NETWORK else SettingsAction.EDIT_NETWORK, body, slug)
            }
        } else {
            DataRow("Identificador", slug)
            DataRow("Región", region)
            DataRow("Emplazamiento", network?.optString("site_name") ?: "—")
            if (notes.isNotEmpty()) Text(notes)
        }
    }
}

private val userRoles = listOf("viewer" to "Solo lectura", "installer" to "Instalador", "operator" to "Operador",
    "admin" to "Administrador", "owner" to "Propietario")

private fun LazyListScope.userSettingsItems(data: JSONObject, state: UiState, vm: AppViewModel) {
    val owner = state.platformSession?.role == PlatformRole.OWNER
    val roles = userRoles.filter { it.first != "owner" || owner }
    items(data.rows("users"), key = { "user-${it.optString("id")}" }) { user ->
        val id = user.optString("id")
        val currentRole = user.optString("role")
        val editable = id != data.optString("you") && (currentRole != "owner" || owner)
        var role by rememberSaveable(currentRole) { mutableStateOf(currentRole) }
        SectionCard(user.optString("display_name").ifEmpty { user.optString("email") }, subtitle = user.optString("email")) {
            DataRow("Rol actual", userRoles.firstOrNull { it.first == currentRole }?.second ?: currentRole)
            if (editable) {
                SettingsSelect("Nuevo rol", role, roles) { role = it }
                ActionButton("Guardar rol", enabled = role != currentRole,
                    confirm = ConfirmSpec("Cambiar rol", "${user.optString("email")} pasará a ${userRoles.first { it.first == role }.second} en este cliente.", "Guardar rol")) {
                    vm.updatePlatformSettings(SettingsAction.USER_ROLE, JSONObject().put("role", role), id)
                }
                ActionButton("Quitar del cliente", confirm = ConfirmSpec("Quitar usuario", "Se revocará el acceso de ${user.optString("email")} a este cliente y sus sesiones. Su cuenta seguirá existiendo.", "Quitar")) {
                    vm.updatePlatformSettings(SettingsAction.REMOVE_USER, JSONObject(), id)
                }
            } else Text(if (id == data.optString("you")) "Tu rol debe cambiarlo otro administrador o propietario." else "Solo un propietario puede gestionar a otro propietario.")
        }
    }
    item("add-user") {
        key(state.settingsRevision) {
            var email by rememberSaveable { mutableStateOf("") }
            var name by rememberSaveable { mutableStateOf("") }
            var role by rememberSaveable { mutableStateOf("viewer") }
            SectionCard("Añadir usuario", subtitle = "Añade una cuenta existente o crea una cuenta con contraseña inicial.") {
                TextInput("Correo electrónico", email, { email = it.take(200) }, keyboard = KeyboardType.Email)
                TextInput("Nombre (opcional)", name, { name = it.take(80) })
                SettingsSelect("Rol", role, roles) { role = it }
                ActionButton("Añadir usuario", enabled = Patterns.EMAIL_ADDRESS.matcher(email.trim()).matches()) {
                    vm.updatePlatformSettings(SettingsAction.ADD_USER, JSONObject().put("email", email.trim()).put("name", name.trim()).put("role", role))
                }
            }
        }
    }
}

@Composable
internal fun CreatedUserCredentialDialog(credential: Pair<String, String>?, onAcknowledge: () -> Unit) {
    if (credential == null) return
    AlertDialog(
        onDismissRequest = {},
        properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false, securePolicy = SecureFlagPolicy.SecureOn),
        title = { Text("Cuenta creada") },
        text = { Column {
            Text(credential.first)
            Text("Contraseña inicial (solo se muestra una vez):")
            Text(credential.second)
            Text("Entrégala por un canal privado. El usuario podrá cambiarla al entrar.")
        } },
        confirmButton = { TextButton(onClick = onAcknowledge) { Text("Ya la he guardado") } },
    )
}

private fun LazyListScope.alarmSettingsItems(data: JSONObject, admin: Boolean, revision: Int, vm: AppViewModel) {
    val channels = data.rows("channels").filter { it.isNull("archived_at") }
    val policies = data.rows("policies").filter { it.isNull("archived_at") }
    item("alarm-scope") {
        SectionCard("Canales y reglas de aviso", subtitle = "Configuración de notificaciones del cliente.") {
            Text("Las reglas determinan a quién avisar y con qué demora. La detección de alarmas se configura en los nodos.")
            DataRow("Canales activos", channels.count { it.optBoolean("enabled") }.toString())
            DataRow("Reglas activas", policies.count { it.optBoolean("enabled") }.toString())
        }
    }
    items(channels, key = { "channel-${it.optString("id")}" }) { channel ->
        SectionCard(channel.optString("name"), subtitle = channel.optString("target")) {
            DataRow("Tipo", if (channel.optString("kind") == "email") "Correo" else "Webhook")
            DataRow("Verificación", if (channel.isNull("verified_at")) "Pendiente" else "Verificado")
            DataRow("Estado", if (channel.optBoolean("enabled")) "Habilitado" else "Deshabilitado")
            if (admin) ActionButton(
                if (channel.isNull("verified_at")) "Enviar aviso de prueba" else "Repetir prueba",
                emphasis = if (channel.isNull("verified_at")) ActionEmphasis.PRIMARY else ActionEmphasis.SUPPORT,
            ) {
                vm.testAlertChannel(channel.optString("id"))
            }
            if (admin) ActionButton("Archivar canal", confirm = ConfirmSpec("Archivar canal", "Este canal dejará de recibir avisos. Revisa las reglas que lo utilizan.", "Archivar")) {
                vm.updatePlatformSettings(SettingsAction.ARCHIVE_CHANNEL, JSONObject(), channel.optString("id"))
            }
        }
    }
    items(policies, key = { "policy-${it.optString("id")}" }) { policy ->
        SectionCard(policy.optString("name")) {
            DataRow("Ámbito", if (policy.isNull("site")) "Todo el cliente" else policy.optString("site_name"))
            DataRow("Severidad mínima", severityLabels.firstOrNull { it.first == policy.optString("min_severity") }?.second ?: policy.optString("min_severity"))
            DataRow("Incluir simulaciones", if (policy.optBoolean("include_simulated")) "Sí" else "No")
            DataRow("Detener al reconocer", if (policy.optBoolean("stop_on_ack")) "Sí" else "No")
            policy.rows("steps").forEach { step ->
                DataRow("Paso ${step.optInt("order")}", "${step.optString("channelName")} · ${step.optInt("delaySeconds")} s")
            }
            if (admin) ActionButton("Archivar regla", confirm = ConfirmSpec("Archivar regla", "Esta regla dejará de generar avisos nuevos.", "Archivar")) {
                vm.updatePlatformSettings(SettingsAction.ARCHIVE_POLICY, JSONObject(), policy.optString("id"))
            }
        }
    }
    if (admin) {
        item("new-channel") { key(revision) { NewChannelForm(vm) } }
        item("new-policy") { key(revision) { NewPolicyForm(channels.filter { it.optBoolean("enabled") }, data.rows("sites"), vm) } }
    }
}

@Composable
private fun NewChannelForm(vm: AppViewModel) {
    var name by rememberSaveable { mutableStateOf("") }
    var kind by rememberSaveable { mutableStateOf("email") }
    // Destinations can include private addresses: do not persist form state to disk.
    var target by remember { mutableStateOf("") }
    val validTarget = if (kind == "email") Patterns.EMAIL_ADDRESS.matcher(target.trim()).matches() else runCatching {
        val uri = java.net.URI(target.trim())
        uri.scheme == "https" && !uri.host.isNullOrEmpty() && uri.userInfo == null && uri.query == null && uri.fragment == null
    }.getOrDefault(false)
    SectionCard("Añadir canal") {
        TextInput("Nombre del canal", name, { name = it.take(120) })
        SettingsSelect("Tipo", kind, listOf("email" to "Correo", "webhook" to "Webhook HTTPS")) { kind = it; target = "" }
        TextInput(if (kind == "email") "Correo de destino" else "URL HTTPS", target, { target = it },
            keyboard = if (kind == "email") KeyboardType.Email else KeyboardType.Uri,
            hint = if (kind == "webhook") "Sin credenciales, parámetros ni fragmentos" else null)
        ActionButton("Crear canal", enabled = name.isNotBlank() && validTarget) {
            vm.updatePlatformSettings(SettingsAction.CREATE_CHANNEL, JSONObject().put("name", name.trim()).put("kind", kind).put("target", target.trim()))
        }
    }
}

private val severityLabels = listOf("critical" to "Crítica", "warning" to "Aviso", "info" to "Información")

@Composable
private fun NewPolicyForm(channels: List<JSONObject>, sites: List<JSONObject>, vm: AppViewModel) {
    var name by rememberSaveable { mutableStateOf("") }
    var severity by rememberSaveable { mutableStateOf("critical") }
    var site by rememberSaveable { mutableStateOf("") }
    var simulated by rememberSaveable { mutableStateOf("false") }
    var stopOnAck by rememberSaveable { mutableStateOf("true") }
    var eventKinds by rememberSaveable { mutableStateOf("") }
    var channelIds by rememberSaveable { mutableStateOf(listOf("")) }
    var delays by rememberSaveable { mutableStateOf(listOf("0")) }
    val kinds = eventKinds.split(',').map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    val validKinds = kinds.size <= 20 && kinds.all { it.length <= 60 && it.matches(Regex("[a-zA-Z0-9][a-zA-Z0-9_.-]*")) }
    SectionCard("Añadir regla de alarmas") {
        TextInput("Nombre de la regla", name, { name = it.take(120) })
        SettingsSelect("Ámbito", site, listOf("" to "Todo el cliente") + sites.filter { it.isNull("archived_at") }.map { it.optString("slug") to it.optString("name") }) { site = it }
        SettingsSelect("Severidad mínima", severity, severityLabels) { severity = it }
        TextInput("Tipos de evento (opcional)", eventKinds, { eventKinds = it }, hint = "Identificadores separados por comas. Vacío: todos.")
        SettingsSelect("Incluir simulaciones", simulated, listOf("false" to "No", "true" to "Sí")) { simulated = it }
        SettingsSelect("Detener avisos al reconocer la alarma", stopOnAck, listOf("true" to "Sí", "false" to "No")) { stopOnAck = it }
        if (channels.isEmpty()) Text("Crea un canal antes de guardar una regla.")
        channelIds.forEachIndexed { index, channelId ->
            SettingsSelect("Paso ${index + 1} · canal", channelId, channels.map { it.optString("id") to it.optString("name") }) { value ->
                channelIds = channelIds.toMutableList().also { it[index] = value }
            }
            TextInput("Paso ${index + 1} · demora en segundos", delays[index], { value ->
                delays = delays.toMutableList().also { it[index] = value.filter(Char::isDigit).take(6) }
            }, keyboard = KeyboardType.Number, hint = "0–604800 segundos desde la alarma")
        }
        if (channelIds.size < 20) ActionButton("Añadir paso") { channelIds = channelIds + ""; delays = delays + "0" }
        if (channelIds.size > 1) ActionButton("Quitar último paso") { channelIds = channelIds.dropLast(1); delays = delays.dropLast(1) }
        val validSteps = channelIds.all { id -> channels.any { it.optString("id") == id } } && delays.all { (it.toIntOrNull() ?: -1) in 0..604800 }
        ActionButton("Crear regla", enabled = name.isNotBlank() && validSteps && validKinds) {
            val steps = JSONArray()
            channelIds.forEachIndexed { i, id -> steps.put(JSONObject().put("channelId", id).put("delaySeconds", delays[i].toInt())) }
            val body = JSONObject().put("name", name.trim()).put("minSeverity", severity).put("eventKinds", JSONArray(kinds))
                .put("includeSimulated", simulated.toBoolean()).put("stopOnAck", stopOnAck.toBoolean()).put("steps", steps)
            if (site.isNotEmpty()) body.put("site", site)
            vm.updatePlatformSettings(SettingsAction.CREATE_POLICY, body)
        }
    }
}
