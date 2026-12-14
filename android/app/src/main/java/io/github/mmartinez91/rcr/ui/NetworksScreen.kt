package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.window.DialogProperties
import io.github.mmartinez91.rcr.core.EnrollRequest
import io.github.mmartinez91.rcr.core.MeshKey
import io.github.mmartinez91.rcr.core.NetworkProfile
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.CollapsibleCard
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.HeroCard
import io.github.mmartinez91.rcr.ui.components.MetricRow
import io.github.mmartinez91.rcr.ui.components.MetricSize
import io.github.mmartinez91.rcr.ui.components.MetricTile
import io.github.mmartinez91.rcr.ui.components.NodeListItem
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.components.SectionHeader
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.status
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

/**
 * Las redes de malla: crear una, elegir con cuál se despliega, y recuperar la
 * frase de paso de la plataforma.
 *
 * LA IDEA QUE ORGANIZA ESTA PANTALLA
 * Una red se crea UNA VEZ y se vuelca en todas las placas que haga falta. La
 * alternativa —teclear la frase en cada placa— parece equivalente y no lo es:
 * la clave sale de PBKDF2(frase, nombre), así que dos frases que difieren en
 * un carácter dan dos claves distintas, y entonces las placas arrancan,
 * transmiten y **no se oyen entre sí**. Seis nodos encendidos y ninguna alarma
 * que llegue a la central. No hay error en pantalla que avise de eso.
 *
 * El botón "Crear red" vive en el FAB de MainActivity: cuando lo pulsa, sube
 * `createRequested` a true; esta pantalla abre el diálogo y avisa con
 * `onCreateConsumed` para que MainActivity baje la señal.
 */
@Composable
fun NetworksScreen(
    state: UiState,
    vm: AppViewModel,
    onDeploy: () -> Unit,
    createRequested: Boolean = false,
    onCreateConsumed: () -> Unit = {},
) {
    var creating by remember { mutableStateOf(false) }
    var recovering by remember { mutableStateOf(false) }
    var forgetting by remember { mutableStateOf<NetworkProfile?>(null) }
    // Elegir la red activa se confirma: cambiarla sin querer mete la
    // siguiente placa en la malla equivocada, y eso es silencioso hasta que
    // los nodos no se oyen en el monte.
    var confirmingSelect by remember { mutableStateOf<NetworkProfile?>(null) }

    LaunchedEffect(createRequested) {
        if (createRequested) {
            creating = true
            onCreateConsumed()
        }
    }

    ScreenList(hasFab = true) {
        item {
            val red = state.activeNetwork
            if (red == null) {
                NoticeCard(
                    title = "Sin red seleccionada.",
                    body = "Elige o crea una red antes de tocar ninguna placa.",
                    severity = Severity.DANGER,
                )
            } else {
                HeroCard(
                    overline = "Desplegando en",
                    title = red.netName,
                    subtitle = "Las placas vírgenes que des de alta entrarán en esta red.",
                ) {
                    DataRow("Huella", red.netId, mono = true)
                    MetricRow {
                        MetricTile(
                            value = red.deployedCount.toString(),
                            label = "Nodos dados de alta",
                            size = MetricSize.MEDIUM,
                            modifier = Modifier.weight(1f),
                        )
                        MetricTile(
                            value = red.nextFreeId.toString(),
                            label = "Siguiente ID libre",
                            size = MetricSize.MEDIUM,
                            mono = true,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (red.tenantName.isNotEmpty()) {
                        DataRow("Cliente", red.tenantName)
                    }
                    Spacer(Modifier.height(Sp.xs))
                    ActionButton(
                        "Buscar placas vírgenes",
                        emphasis = ActionEmphasis.PRIMARY,
                    ) { onDeploy() }
                }
            }
        }

        if (state.networks.isNotEmpty()) {
            item {
                SectionCard(title = "Redes en este móvil") {
                    state.networks.forEachIndexed { index, red ->
                        val esActiva = red.id == state.activeNetwork?.id
                        var menuOpen by remember(red.id) { mutableStateOf(false) }
                        NodeListItem(
                            title = red.netName,
                            subtitle = "huella ${red.netId} · ${red.deployedCount} nodos" +
                                if (red.tenantName.isNotEmpty()) " · ${red.tenantName}" else "",
                            badge = if (red.escrowed) "Copia en la plataforma" else "Sin copia",
                            badgeSeverity = if (red.escrowed) Severity.OK else Severity.DANGER,
                            selected = esActiva,
                            leading = { RadioButton(selected = esActiva, onClick = null) },
                            overflow = {
                                Box {
                                    IconButton(
                                        onClick = { menuOpen = true },
                                        modifier = Modifier.size(Sp.touchMin),
                                    ) {
                                        Icon(
                                            Icons.Filled.MoreVert,
                                            contentDescription = "Más opciones",
                                        )
                                    }
                                    DropdownMenu(
                                        expanded = menuOpen,
                                        onDismissRequest = { menuOpen = false },
                                    ) {
                                        val puedeSubir = state.platformLoggedIn && !red.escrowed
                                        if (puedeSubir) {
                                            DropdownMenuItem(
                                                text = { Text("Subir copia") },
                                                onClick = {
                                                    menuOpen = false
                                                    vm.escrowNetwork(red.id)
                                                },
                                                modifier = Modifier.heightIn(min = Sp.touchMin),
                                            )
                                            HorizontalDivider()
                                            Spacer(Modifier.height(Sp.m))
                                        }
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    "Borrar",
                                                    color = MaterialTheme.status.danger,
                                                )
                                            },
                                            onClick = {
                                                menuOpen = false
                                                forgetting = red
                                            },
                                            modifier = Modifier.heightIn(min = Sp.touchMin),
                                        )
                                    }
                                }
                            },
                            onClick = if (esActiva) null else ({ confirmingSelect = red }),
                        )
                        if (index < state.networks.lastIndex) ThinDivider()
                    }
                }
            }
        }

        item {
            SectionCard(title = "Traer una red de la plataforma") {
                ActionButton(
                    "Recuperar",
                    enabled = state.platformLoggedIn,
                ) { recovering = true }
                if (!state.platformLoggedIn) {
                    Text(
                        "Para recuperar una red hay que entrar en la plataforma.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = Sp.hair),
                    )
                }
            }
        }

        item {
            CollapsibleCard(
                title = "Copia de seguridad de la frase",
                subtitle = "Cómo funciona, y qué implica.",
            ) {
                // Se dice en la propia app, no solo en el código: quien decide
                // marcar la casilla tiene que saber lo que activa.
                Text(
                    "La frase de paso de cada red se puede guardar en la " +
                        "plataforma, como las claves de recuperación de BitLocker. " +
                        "Sirve para dos cosas: recuperar la red si el cliente " +
                        "pierde la frase, y configurar un móvil nuevo sin volver a " +
                        "teclearla.",
                    style = MaterialTheme.typography.bodyLarge,
                )
                Spacer(Modifier.height(Sp.xs))
                Text(
                    "Lo que cuesta: de la frase sale la clave de la malla, y con " +
                        "ella el código de emparejamiento de cualquier nodo de esa " +
                        "red. Se guarda cifrada con una clave que no está en la " +
                        "base de datos, leerla exige rol de administrador, y cada " +
                        "lectura queda registrada con quién y cuándo.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }

    if (creating) {
        CreateNetworkDialog(
            canEscrow = state.platformLoggedIn,
            tenantName = state.platformSession?.tenantName ?: "",
            onDismiss = { creating = false },
            onCreate = { name, pass, escrow ->
                creating = false
                vm.createNetwork(name, pass, escrow)
            },
        )
    }

    if (recovering) {
        RecoverNetworkDialog(
            onDismiss = { recovering = false },
            onRecover = { slug, motivo ->
                recovering = false
                vm.recoverNetwork(slug, motivo)
            },
        )
    }

    confirmingSelect?.let { red ->
        AlertDialog(
            onDismissRequest = { confirmingSelect = null },
            title = { Text("Desplegar en ${red.netName}") },
            text = {
                Text(
                    "Las placas vírgenes que des de alta a partir de ahora " +
                        "entrarán en esta red, no en la que estaba elegida.",
                    style = MaterialTheme.typography.bodyLarge,
                )
            },
            // Apilados a ancho completo, cancelar arriba: dos botones a 8 dp
            // al final de un diálogo, con guantes, son una moneda al aire.
            confirmButton = {
                Column(Modifier.fillMaxWidth()) {
                    FilledTonalButton(
                        onClick = { confirmingSelect = null },
                        modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
                    ) { Text("Cancelar") }
                    Spacer(Modifier.height(Sp.m))
                    BrandButton(
                        onClick = {
                            vm.selectNetwork(red.id)
                            confirmingSelect = null
                        },
                        modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchWrite),
                    ) { Text("Desplegar aquí") }
                }
            },
            dismissButton = null,
        )
    }

    forgetting?.let { red ->
        AlertDialog(
            onDismissRequest = { forgetting = null },
            title = { Text("¿Borrar \"${red.netName}\" de este móvil?") },
            text = {
                Text(
                    if (red.escrowed) {
                        "La frase está guardada en la plataforma, así que se puede " +
                            "recuperar. Los ${red.deployedCount} nodos ya dados de " +
                            "alta siguen funcionando: esto solo borra la copia de " +
                            "este móvil."
                    } else {
                        "ESTA RED NO TIENE COPIA EN LA PLATAFORMA. Si borras la " +
                            "frase de aquí, no hay forma de recuperarla, y no " +
                            "podrás dar de alta más placas en esta red ni calcular " +
                            "el código de un nodo que se pierda. Los nodos ya " +
                            "dados de alta siguen funcionando."
                    }
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.forgetNetwork(red.id)
                    forgetting = null
                }) { Text("Borrar") }
            },
            dismissButton = {
                TextButton(onClick = { forgetting = null }) { Text("Cancelar") }
            },
        )
    }
}

@Composable
internal fun CreateNetworkDialog(
    canEscrow: Boolean,
    tenantName: String,
    onDismiss: () -> Unit,
    onCreate: (String, String, Boolean) -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var pass by remember { mutableStateOf("") }
    var pass2 by remember { mutableStateOf("") }
    var escrow by remember { mutableStateOf(canEscrow) }

    val problemas = MeshKey.problems(name, pass)
    // Se pide dos veces porque un error de tecleo en la frase NO da un error:
    // da una red distinta con el mismo nombre, y eso se descubre en el monte
    // cuando los nodos no se oyen.
    val iguales = pass.isNotEmpty() && pass == pass2
    val puede = problemas.isEmpty() && iguales

    AlertDialog(
        onDismissRequest = onDismiss,
        // Ni por toque fuera ni con Atras. Con el teclado abierto los campos
        // quedan cerca del borde del dialogo, y un toque a un dedo de mas
        // descartaba el formulario con la frase ya teclada dos veces. Se
        // sale por Cancelar, que es explicito.
        properties = DialogProperties(
            dismissOnClickOutside = false,
            dismissOnBackPress = false,
        ),
        title = { Text("Crear red de malla") },
        text = {
            // Desplazable: el teclado se come media pantalla y sin esto los
            // ultimos campos quedan debajo, inalcanzables.
            Column(Modifier.verticalScroll(rememberScrollState())) {
                TextInput(
                    label = "Nombre de la red",
                    value = name,
                    onChange = { name = EnrollRequest.sanitize(it, MeshKey.NAME_MAX) },
                    hint = "1..${MeshKey.NAME_MAX} caracteres, sin acentos",
                )
                TextInput(
                    label = "Frase de paso",
                    value = pass,
                    onChange = { pass = EnrollRequest.sanitize(it, MeshKey.PASS_MAX) },
                    hint = "${MeshKey.PASS_MIN}..${MeshKey.PASS_MAX} caracteres",
                    mono = true,
                )
                TextInput(
                    label = "Repite la frase",
                    value = pass2,
                    onChange = { pass2 = EnrollRequest.sanitize(it, MeshKey.PASS_MAX) },
                    hint = if (pass2.isNotEmpty() && !iguales) "no coinciden" else null,
                    mono = true,
                    isError = pass2.isNotEmpty() && !iguales,
                )
                if (problemas.isNotEmpty() && (name.isNotEmpty() || pass.isNotEmpty())) {
                    Text(
                        problemas.joinToString("\n") { "· ${it.campo}: ${it.porQue}" },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(top = Sp.hair),
                    )
                }
                Spacer(Modifier.height(Sp.xs))
                if (canEscrow) {
                    SwitchRow(
                        label = "Guardar copia en la plataforma" +
                            if (tenantName.isNotEmpty()) " ($tenantName)" else "",
                        checked = escrow,
                        supporting = "Cifrada. Leerla exige rol de administrador y queda " +
                            "registrado quién lo hizo.",
                        onChange = { escrow = it },
                    )
                } else {
                    Text(
                        "Sin sesión en la plataforma: esta red vivirá SOLO en este " +
                            "móvil. Si lo pierdes, no hay forma de recuperar la " +
                            "frase ni de dar de alta más placas en esta red.",
                        style = MaterialTheme.typography.bodySmall,
                        color = StatusBad,
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onCreate(name, pass, escrow) },
                enabled = puede,
            ) { Text("Crear") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
    )
}

@Composable
internal fun RecoverNetworkDialog(
    onDismiss: () -> Unit,
    onRecover: (String, String) -> Unit,
) {
    var slug by remember { mutableStateOf("") }
    var motivo by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            dismissOnClickOutside = false,
            dismissOnBackPress = false,
        ),
        title = { Text("Recuperar la frase de una red") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(
                    "Trae de la plataforma la frase de paso de una red ya creada, " +
                        "para poder desplegar placas desde este móvil.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(Sp.xs))
                TextInput(
                    label = "Identificador de la red",
                    value = slug,
                    onChange = { slug = it.lowercase().filter { c -> c.isLetterOrDigit() || c == '-' } },
                    hint = "como aparece en la plataforma",
                    mono = true,
                )
                TextInput(
                    label = "Motivo",
                    value = motivo,
                    onChange = { motivo = it.take(200) },
                    hint = "queda en el registro de accesos",
                )
                Spacer(Modifier.height(Sp.xs))
                Text(
                    "Hace falta rol de administrador. Este acceso quedará " +
                        "registrado y el cliente puede consultarlo.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onRecover(slug, motivo) },
                // El motivo es obligatorio: un registro de accesos lleno de
                // lineas sin explicacion no sirve para auditar nada.
                enabled = slug.isNotEmpty() && motivo.length >= 4,
            ) { Text("Recuperar") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancelar") } },
    )
}
