package io.github.mmartinez91.rcr

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CloudUpload
import androidx.compose.material.icons.filled.Sensors
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import io.github.mmartinez91.rcr.ui.BottomNav
import io.github.mmartinez91.rcr.ui.BusyVeil
import io.github.mmartinez91.rcr.ui.HomeScreen
import io.github.mmartinez91.rcr.ui.LoginScreen
import io.github.mmartinez91.rcr.ui.MapScreen
import io.github.mmartinez91.rcr.ui.SettingsScreen
import io.github.mmartinez91.rcr.ui.Tab
import io.github.mmartinez91.rcr.ui.components.AppSnackbarHost
import io.github.mmartinez91.rcr.ui.components.PrimaryAction
import io.github.mmartinez91.rcr.ui.components.MessageRelay
import io.github.mmartinez91.rcr.ui.EnrollScreen
import io.github.mmartinez91.rcr.ui.ModernNetworksScreen
import io.github.mmartinez91.rcr.ui.NodeScreen
import io.github.mmartinez91.rcr.ui.PairingSavedScreen
import io.github.mmartinez91.rcr.ui.NodesScreen
import io.github.mmartinez91.rcr.ui.RcrTheme
import io.github.mmartinez91.rcr.ui.theme.RcrYellow
import io.github.mmartinez91.rcr.vm.AppViewModel

/**
 * App de configuracion de nodos RCR.
 *
 * NAVEGACION: DOS EJES, NO UN GRAFO
 *
 * Eje 1, la barra inferior: cinco secciones fijas (ver [Tab]), Inicio en el
 * centro. Se puede saltar entre ellas en cualquier momento.
 *
 * Eje 2, el detalle: [Detail], que se abre ENCIMA de la seccion actual cuando
 * hay una sesion con un nodo. La seccion de debajo se recuerda, asi que cerrar
 * el detalle devuelve a donde se estaba y no a un inicio arbitrario.
 *
 * Sigue sin libreria de navegacion. Con cinco destinos planos y un solo nivel
 * de detalle, dos variables de estado hacen el trabajo sin anadir una
 * dependencia, un grafo que mantener y una capa de argumentos serializables
 * entre pantallas que comparten un unico ViewModel.
 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Borde a borde. Con targetSdk 35, Android 15 lo impone de todas
        // formas; declararlo es lo que permite ADEMAS controlar el color de
        // los iconos de las barras del sistema. Sin esta llamada, la
        // apariencia la heredaba del tema XML —que era oscuro— y el reloj
        // salia en blanco sobre la barra clara de la app.
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setContent {
            val oscuro = isSystemInDarkTheme()
            val vista = LocalView.current
            if (!vista.isInEditMode) {
                // Iconos oscuros sobre tema claro y al reves. Va en un efecto
                // secundario y no en la composicion porque toca la ventana,
                // que no es estado de Compose.
                SideEffect {
                    val ventana = (vista.context as android.app.Activity).window
                    WindowCompat.getInsetsController(ventana, vista).apply {
                        isAppearanceLightStatusBars = !oscuro
                        isAppearanceLightNavigationBars = !oscuro
                    }
                }
            }
            RcrTheme {
                AppRoot()
            }
        }
    }
}

/**
 * Lo que se abre por encima de una seccion. null = ninguno.
 *
 * Los tres nacen de tener una sesion abierta con hierro, y por eso no son
 * secciones de la barra: no se puede "ir" a ellos, se llega al conectar.
 */
private enum class Detail {
    /** Un nodo dado de alta, con su ficha y sus pestanas. */
    NODE,

    /** Una placa virgen: solo admite el alta. */
    ENROLL,

    /**
     * El codigo recien salido de un alta.
     *
     * Pantalla propia y no un dialogo: un dialogo se cierra tocando fuera, y
     * este codigo es lo unico que permite volver a entrar en el nodo que acaba
     * de reiniciarse. Mientras esta abierta se OCULTA la barra inferior: no es
     * un descuido, es lo unico de la app que no se puede perder por un toque.
     */
    PAIRING,
}

/**
 * Permisos que hacen falta segun la version.
 *
 * Hasta Android 11 el escaneo BLE exigia permiso de UBICACION, porque con las
 * balizas de alrededor se puede deducir donde estas. Desde Android 12 hay
 * permisos propios de Bluetooth. Se piden los del sistema en el que corre y no
 * todos a la vez: pedir permisos que no se van a usar es la forma mas rapida
 * de que el usuario deniegue el que si hace falta.
 */
private fun requiredPermissions(): Array<String> =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        arrayOf(
            Manifest.permission.BLUETOOTH_SCAN,
            Manifest.permission.BLUETOOTH_CONNECT,
            // La ubicacion no es por el BLE, es porque la app escribe la
            // posicion GPS del poste: es su razon de existir.
            //
            // Desde Android 12 las dos se piden JUNTAS o el sistema no ofrece
            // la opcion de precisa. La aproximada por si sola no vale para
            // situar un poste (kilometros de error), pero hay que pedirla para
            // que el usuario pueda conceder la precisa.
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
        )
    } else {
        arrayOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
        )
    }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AppRoot() {
    val vm: AppViewModel = viewModel()
    val state by vm.state.collectAsState()
    val context = LocalContext.current

    if (!state.accessGranted) {
        LoginScreen(state = state, vm = vm)
        return
    }

    var tab by remember { mutableStateOf(Tab.HOME) }
    var detail by remember { mutableStateOf<Detail?>(null) }
    // El FAB de Redes no puede abrir el dialogo de crear directamente (el
    // dialogo es estado local de la pantalla): esto es la senal de un solo
    // uso que la pantalla consume.
    var networksCreate by remember { mutableStateOf(false) }
    var granted by remember {
        mutableStateOf(
            requiredPermissions().all {
                ContextCompat.checkSelfPermission(context, it) ==
                    PackageManager.PERMISSION_GRANTED
            }
        )
    }

    val askPermissions = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { result ->
        // Se exige la PRECISA. Si el usuario solo concede la aproximada, el
        // Bluetooth funcionaria pero el GPS daria kilometros de error, y
        // escribir eso en un nodo antiincendios es peor que no escribir nada.
        granted = result[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                result[Manifest.permission.BLUETOOTH_SCAN] == true)
    }

    // El detalle se DERIVA del estado de la sesion, no se navega a mano desde
    // cada boton. Asi una desconexion inesperada —nodo reiniciado, Bluetooth
    // caido— tambien cierra una pantalla que ya no representa nada.
    //
    // En un efecto y no en la composicion: escribir estado mientras se compone
    // provoca recomposiciones en cadena.
    //
    // La clave es sessionId y no isConnected: conectar a otro nodo sin pasar
    // por desconectado no cambia el booleano, asi que el efecto no se
    // relanzaba y la pantalla del nodo quedaba inalcanzable con una sesion
    // abierta por detras. sessionId cambia en CADA conexion y vuelve a null al
    // desconectar, asi que sirve para las dos cosas.
    LaunchedEffect(state.sessionId) {
        detail = when {
            state.isConnected -> Detail.NODE
            state.virginBoard != null -> Detail.ENROLL
            detail == Detail.NODE || detail == Detail.ENROLL -> null
            else -> detail
        }
    }

    // El codigo de emparejamiento GANA a cualquier otra navegacion mientras
    // exista.
    LaunchedEffect(state.freshPairing) {
        detail = if (state.freshPairing != null) {
            Detail.PAIRING
        } else if (detail == Detail.PAIRING) {
            null
        } else {
            detail
        }
    }

    val locationGranted = ContextCompat.checkSelfPermission(
        context, Manifest.permission.ACCESS_FINE_LOCATION
    ) == PackageManager.PERMISSION_GRANTED

    // La pantalla no se apaga mientras hay una sesion abierta con un nodo:
    // el tecnico esta en la escalera con las dos manos ocupadas, y despertar
    // un movil con guantes no sale a la primera. Solo mientras dura la
    // sesion: fuera de ella, el ahorro de bateria vuelve a mandar.
    val vista2 = LocalView.current
    SideEffect {
        val ventana = (vista2.context as android.app.Activity).window
        if (state.isConnected || state.virginBoard != null) {
            ventana.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            ventana.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    val bloqueado = detail == Detail.PAIRING

    // Atras del sistema. No habia ninguno fuera de Ajustes: el gesto de atras
    // dentro de la ficha de un nodo CERRABA LA APP en lugar de volver a la
    // lista, con la sesion BLE abierta. Hace lo mismo que la flecha de la
    // cabecera (soltar la placa y volver), y desde una pestana que no es
    // Inicio vuelve a Inicio antes de salir, como el resto de apps.
    // Desde PAIRING no hay vuelta: ver el navigationIcon.
    BackHandler(enabled = detail != null && !bloqueado && state.busy == null) {
        vm.disconnect()
        detail = null
    }
    BackHandler(enabled = detail == null && tab != Tab.HOME) { tab = Tab.HOME }

    val snackbarHostState = remember { SnackbarHostState() }

    // Avisos cortos que se van solos; errores que se quedan hasta despacharse.
    // Ver el KDoc de MessageRelay para por que consume al lanzar.
    MessageRelay(
        message = state.message,
        error = state.error,
        hostState = snackbarHostState,
        onConsumed = { vm.dismissMessage() },
    )

    Scaffold(
        containerColor = MaterialTheme.colorScheme.surface,
        snackbarHost = { AppSnackbarHost(snackbarHostState) },
        topBar = {
            Column {
                TopAppBar(
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.surface,
                        scrolledContainerColor = MaterialTheme.colorScheme.surfaceContainer,
                        titleContentColor = MaterialTheme.colorScheme.primary,
                        navigationIconContentColor = MaterialTheme.colorScheme.primary,
                        actionIconContentColor = MaterialTheme.colorScheme.secondary,
                    ),
                    title = {
                        Column {
                        val heading = when (detail) {
                                Detail.NODE -> state.connected?.let {
                                    "${it.hello.role.short}-${it.hello.id}"
                                } ?: "Nodo"
                                Detail.ENROLL -> "Alta de placa"
                                Detail.PAIRING -> "Guarda el código"
                                null -> when (tab) {
                                    Tab.HOME -> "RCR"
                                    Tab.MAP -> "Mapa"
                                    Tab.NETWORKS -> "Redes"
                                    Tab.NODES -> "Nodos"
                                    Tab.SETTINGS -> "Ajustes"
                                }
                            }
                        if (detail == null && tab == Tab.HOME) {
                            Text(
                                buildAnnotatedString {
                                    withStyle(SpanStyle(MaterialTheme.colorScheme.primary)) {
                                        append("RCR")
                                    }
                                    append(" ")
                                    withStyle(
                                        SpanStyle(MaterialTheme.colorScheme.secondaryContainer),
                                    ) {
                                        append("LoRa")
                                    }
                                },
                                style = MaterialTheme.typography.titleLarge,
                            )
                        } else {
                            // Todas las cabeceras alineadas igual: tres pestanas
                            // centraban el titulo y dos no, y al cambiar de
                            // pestana el titulo saltaba de sitio.
                            Text(
                                heading,
                                style = MaterialTheme.typography.titleLarge,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                        val sub = when (detail) {
                            Detail.NODE -> state.connected?.transportLabel
                            Detail.ENROLL -> state.virginBoard?.transportLabel
                            Detail.PAIRING -> state.freshPairing?.let {
                                "nodo ${it.nodeId} en ${it.netName}"
                            }
                            null -> when (tab) {
                                Tab.HOME -> state.platformSession?.summary
                                    ?: state.activeNetwork?.let {
                                        "red ${it.netName} · ${it.netId}"
                                    }
                                Tab.NETWORKS -> null
                                Tab.NODES -> null
                                Tab.MAP -> state.saved.count { it.hasPosition }
                                    .let { n -> if (n > 0) "$n con posición" else null }
                                Tab.SETTINGS -> null
                            }
                        }
                        if (sub != null) {
                            Text(
                                sub,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    },
                    navigationIcon = {
                    // Desde PAIRING no hay vuelta atras: salir sin anotar el
                    // codigo deja el nodo inalcanzable, asi que no se ofrece.
                    if (detail != null && !bloqueado) {
                        // Deshabilitado mientras hay algo en curso: esta barra
                        // vive FUERA del velo de "ocupado", asi que el velo no
                        // la tapa. Desconectar en medio de una lectura dejaba
                        // la app velada con un texto falso hasta el timeout.
                        IconButton(
                            enabled = state.busy == null,
                            onClick = {
                                vm.disconnect()
                                detail = null
                            },
                        ) {
                            Icon(
                                Icons.AutoMirrored.Filled.ArrowBack,
                                contentDescription = "Atrás",
                            )
                        }
                    }
                    },
                    actions = {
                    if (detail == Detail.NODE) {
                        IconButton(
                            enabled = state.busy == null,
                            onClick = { vm.refresh() },
                        ) {
                            Icon(Icons.Filled.Refresh, contentDescription = "Releer")
                        }
                    } else if (detail == null && tab == Tab.NODES) {
                        IconButton(
                            enabled = state.busy == null,
                            onClick = {
                                if (!granted) {
                                    askPermissions.launch(requiredPermissions())
                                } else if (state.scanning) {
                                    vm.stopScan()
                                } else {
                                    vm.startScan()
                                }
                            },
                        ) {
                            Icon(
                                Icons.Filled.Search,
                                contentDescription = if (state.scanning) {
                                    "Detener búsqueda"
                                } else {
                                    "Buscar nodos"
                                },
                            )
                        }
                        // Aqui habia un circulo con el numero de nodos: repetia
                        // el "Todos (n)" y el "n nodos" de justo debajo, y
                        // pegado al borde se salia de la pantalla.
                    } else if (detail == null && tab == Tab.NETWORKS) {
                        IconButton(
                            enabled = state.busy == null,
                            onClick = { networksCreate = true },
                        ) {
                            Icon(Icons.Filled.Add, contentDescription = "Crear red")
                        }
                    }
                    },
                )
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(3.dp)
                        .background(
                            Brush.horizontalGradient(
                                listOf(
                                    MaterialTheme.colorScheme.primary,
                                    MaterialTheme.colorScheme.secondaryContainer,
                                    RcrYellow,
                                ),
                            ),
                        ),
                )
            }
        },
        floatingActionButton = {
            // EL CONTRATO DEL FAB (ver PrimaryAction): nunca deshabilitado.
            // Con una operacion en curso NO SE COMPONE - el velo no lo cubre
            // porque vive fuera del padding del Scaffold, asi que ocultarlo es
            // la unica barrera contra un toque durante una escritura BLE.
            // Si falta una precondicion, CAMBIA de accion, no se apaga.
            if (detail == null && state.busy == null) {
                when (tab) {
                    Tab.HOME -> PrimaryAction(
                        text = "Buscar nodos",
                        icon = Icons.Filled.Sensors,
                        onClick = {
                            tab = Tab.NODES
                            if (granted) vm.startScan()
                            else askPermissions.launch(requiredPermissions())
                        },
                    )
                    // En Nodos, la búsqueda vive en la lupa de la cabecera.
                    Tab.NODES -> {}
                    Tab.SETTINGS -> if (state.platformLoggedIn && state.pendingCount > 0) {
                        PrimaryAction(
                            text = "Subir ahora",
                            icon = Icons.Filled.CloudUpload,
                            onClick = { vm.syncPlatform() },
                            badge = state.pendingCount,
                        )
                    }
                    // En Redes, crear vive en el icono + de la cabecera.
                    Tab.NETWORKS -> {}
                    // MAP sin FAB: competiria con el lienzo del croquis.
                    else -> {}
                }
            }
        },
        bottomBar = {
            if (!bloqueado) {
                BottomNav(
                    current = tab,
                    onSelect = { destino ->
                        // Salir del alta SUELTA la placa: una sesion de
                        // configuracion abierta bloquea la radio del nodo, y
                        // el codigo a medio teclear se pierde igual. Salir del
                        // nodo NO la suelta: reconectar por BLE en el monte no
                        // es gratis, y a la plataforma se va a mirar los
                        // pendientes precisamente en medio de configurar.
                        if (detail == Detail.ENROLL) vm.disconnect()
                        detail = null
                        tab = destino
                    },
                    pendingCount = state.pendingCount,
                    nodeCount = state.discovered.count { it.looksVirgin },
                    enabled = state.busy == null,
                )
            }
        },
    ) { padding ->
        Box(
            Modifier
                .fillMaxSize()
                .padding(padding)
                // Lo que el Scaffold ya aparto (barras del sistema, barra
                // inferior) no se vuelve a apartar: sin esto, el imePadding()
                // de ScreenList sumaba otra vez la barra de navegacion al
                // abrir el teclado y el contenido subia de mas.
                .consumeWindowInsets(padding)
                .background(
                    Brush.verticalGradient(
                        if (
                            detail == null && (
                                tab == Tab.SETTINGS ||
                                    tab == Tab.NODES ||
                                    tab == Tab.NETWORKS
                            )
                        ) {
                            listOf(
                                MaterialTheme.colorScheme.surface,
                                MaterialTheme.colorScheme.surface,
                            )
                        } else {
                            listOf(
                                MaterialTheme.colorScheme.primary.copy(alpha = 0.12f),
                                MaterialTheme.colorScheme.surface.copy(alpha = 0f),
                                MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.10f),
                            )
                        },
                    ),
                ),
        ) {
            Column {
                when (detail) {
                    Detail.NODE -> NodeScreen(
                        state = state,
                        vm = vm,
                        hasLocationPermission = locationGranted,
                    )
                    Detail.ENROLL -> EnrollScreen(state = state, vm = vm)
                    Detail.PAIRING -> PairingSavedScreen(state = state, vm = vm)
                    null -> when (tab) {
                        Tab.HOME -> HomeScreen(
                            state = state,
                            vm = vm,
                            onGoTo = { tab = it },
                            onOpenNode = { detail = Detail.NODE },
                        )
                        Tab.MAP -> MapScreen(
                            state = state,
                            vm = vm,
                            onOpenNode = { detail = Detail.NODE },
                        )
                        Tab.NETWORKS -> ModernNetworksScreen(
                            state = state,
                            vm = vm,
                            onDeploy = { tab = Tab.NODES },
                            createRequested = networksCreate,
                            onCreateConsumed = { networksCreate = false },
                        )
                        Tab.NODES -> NodesScreen(
                            state = state,
                            vm = vm,
                            onOpenNode = { detail = Detail.NODE },
                            onRequestPermissions = {
                                askPermissions.launch(requiredPermissions())
                            },
                            hasPermissions = granted,
                        )
                        Tab.SETTINGS -> SettingsScreen(
                            state = state,
                            vm = vm,
                            onOpenTab = { tab = it },
                        )
                    }
                }
            }
            BusyVeil(
                what = state.busy,
                // La salida de emergencia: a los 5 s el velo ofrece cancelar.
                // Solo con una sesion de hierro delante - vm.disconnect() es
                // exactamente lo que el tecnico haria si el velo no lo tapara.
                onCancel = if (state.isConnected || state.virginBoard != null) {
                    { vm.disconnect() }
                } else {
                    null
                },
            )
        }
    }
}
