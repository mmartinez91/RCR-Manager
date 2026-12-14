package io.github.mmartinez91.rcr.ui

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.core.net.toUri
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

@Composable
private fun AndroidSettingsButton(label: String, action: String, app: Boolean = false) {
    val context = LocalContext.current
    ActionButton(label) {
        val intent = Intent(action).apply {
            if (app) data = "package:${context.packageName}".toUri()
        }
        try {
            context.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(context, "Este dispositivo no ofrece ese panel de ajustes", Toast.LENGTH_LONG).show()
        }
    }
}

@Composable
internal fun LocalConnectionSettings(state: UiState, vm: AppViewModel, onOpenTab: (Tab) -> Unit) {
    SectionCard("Bluetooth y Wi-Fi", subtitle = "Configura las conexiones del móvil y busca nodos cercanos.") {
        DataRow("Sesión local", state.connected?.transportLabel ?: "Sin conexión")
        DataRow("Búsqueda", if (state.scanning) "En curso" else "Detenida")
        AndroidSettingsButton("Configurar Bluetooth", Settings.ACTION_BLUETOOTH_SETTINGS)
        AndroidSettingsButton("Configurar Wi-Fi", Settings.ACTION_WIFI_SETTINGS)
        AndroidSettingsButton("Permisos de Bluetooth y ubicación", Settings.ACTION_APPLICATION_DETAILS_SETTINGS, true)
        ActionButton("Buscar y conectar nodos") { onOpenTab(Tab.NODES) }
        if (state.scanning) ActionButton("Detener búsqueda") { vm.stopScan() }
        if (state.isConnected) ActionButton("Desconectar nodo") { vm.disconnect() }
    }
}

@Composable
internal fun AppSystemSettings() {
    SectionCard("Sistema", subtitle = "Ajustes de Android para RCR.") {
        AndroidSettingsButton("Permisos y batería de la aplicación", Settings.ACTION_APPLICATION_DETAILS_SETTINGS, true)
        AndroidSettingsButton("Configurar ubicación", Settings.ACTION_LOCATION_SOURCE_SETTINGS)
        Text("La ubicación precisa se utiliza para instalar y posicionar los nodos.")
    }
}

@Composable
internal fun SystemInformation(state: UiState) {
    val context = LocalContext.current
    val info = context.packageManager.getPackageInfo(context.packageName, 0)
    SectionCard("RCR") {
        DataRow("Versión de la app", info.versionName ?: "—")
        DataRow("Paquete", context.packageName)
        DataRow("Android", "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        DataRow("Dispositivo", "${Build.MANUFACTURER} ${Build.MODEL}")
        DataRow("Acceso", if (state.platformLoggedIn) state.platformUser else "Invitado")
        DataRow("Cliente", state.platformSession?.tenantName?.ifEmpty { state.platformSession.tenantSlug } ?: "—")
        DataRow("Firmware del nodo", state.connected?.hello?.fw ?: "Sin nodo conectado")
        DataRow("Cambios pendientes", state.pendingCount.toString())
    }
}
