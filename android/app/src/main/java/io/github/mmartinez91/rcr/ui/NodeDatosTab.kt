package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.SettingsInputComponent
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.github.mmartinez91.rcr.core.Canal
import io.github.mmartinez91.rcr.core.DatosConfig
import io.github.mmartinez91.rcr.core.Fuente
import io.github.mmartinez91.rcr.core.Lecturas
import io.github.mmartinez91.rcr.core.MAGNITUDES
import io.github.mmartinez91.rcr.core.ModoPuerto
import io.github.mmartinez91.rcr.core.PRIORIDADES
import io.github.mmartinez91.rcr.core.Plantillas
import io.github.mmartinez91.rcr.core.TIPOS_COMPUESTOS
import io.github.mmartinez91.rcr.core.nombrePin
import io.github.mmartinez91.rcr.core.tipoDeMagnitud
import io.github.mmartinez91.rcr.ui.components.ActionButton
import io.github.mmartinez91.rcr.ui.components.ActionEmphasis
import io.github.mmartinez91.rcr.ui.components.DataRow
import io.github.mmartinez91.rcr.ui.components.EmptyState
import io.github.mmartinez91.rcr.ui.components.NoticeCard
import io.github.mmartinez91.rcr.ui.components.ScreenList
import io.github.mmartinez91.rcr.ui.theme.Severity
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.vm.AppViewModel

// Velocidades que el firmware acepta (data_node.cpp, baudiosValidos): si el
// nodo no la admite, la app no la ofrece.
private val BAUDIOS = listOf(1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200)

/** Perfiles de placa del firmware (datos.placa). */
private val PLACAS = listOf("heltec", "base_a")
private fun nombrePlaca(p: String) = if (p == "base_a") "Placa base rev. A" else "Heltec suelta"

/**
 * Pestana Datos: que lee el nodo, por su RS-485 o por sus propios pines, y
 * que hace con ello (docs/config-link.md §12 y docs/datos-genericos.md).
 *
 * Todo se edita sobre un BORRADOR y solo se manda al pulsar Guardar: el nodo
 * sustituye la lista de canales entera, asi que mandar canal a canal dejaria
 * el poste con configuraciones intermedias que nadie ha decidido.
 */
@Composable
internal fun DatosTab(datos: DatosConfig?, lecturas: Lecturas?, busy: Boolean, vm: AppViewModel) {
    LaunchedEffect(Unit) { if (datos == null) vm.loadDatos() }

    if (datos == null) {
        ScreenList(hasFab = false) {
            item {
                EmptyState(
                    icon = Icons.Filled.SettingsInputComponent,
                    title = "Sin datos del puerto RS-485",
                    body = "Pulsa Leer. Si el nodo sigue sin contestar esta sección, su " +
                        "firmware es anterior a los canales configurables y hay que " +
                        "actualizarlo por USB.",
                    primaryAction = {
                        ActionButton("Leer del nodo", emphasis = ActionEmphasis.PRIMARY,
                            enabled = !busy) { vm.loadDatos() }
                    },
                )
            }
        }
        return
    }

    // Borrador. remember(datos): tras guardar o releer, el borrador vuelve a ser
    // lo que el nodo dice que tiene.
    var cfg by remember(datos) { mutableStateOf(datos) }
    var editando by remember { mutableStateOf<Canal?>(null) }
    var esNuevo by remember { mutableStateOf(false) }
    var verPlantillas by remember { mutableStateOf(false) }
    // Lo que la plantilla aplicada pide revisar, hasta que se guarda o descarta
    var revisar by remember(datos) { mutableStateOf<String?>(null) }
    val hayCambios = cfg != datos
    val hayGps = cfg.canales.any { it.fuente == Fuente.GPS }

    ScreenList(hasFab = false) {
        if (hayCambios) {
            item {
                NoticeCard(
                    title = "Cambios sin guardar",
                    body = "Lo de abajo todavía NO está en el nodo. Pulsa Guardar en el nodo " +
                        "para mandarlo, o Descartar para volver a lo que tiene." +
                        (revisar?.let { "\n\nRevisa antes: $it" } ?: ""),
                    severity = Severity.WARN,
                )
            }
        }

        if (cfg.v3) {
            item {
                SectionCard(
                    title = "Placa",
                    subtitle = "Dónde va enchufado el Heltec. Cambia los pines que admite el " +
                        "nodo: en la placa base, el relé y las entradas analógicas van por I2C.",
                ) {
                    ChoiceRow(
                        label = "Montaje",
                        options = PLACAS,
                        selected = cfg.placa ?: "heltec",
                        labelOf = ::nombrePlaca,
                        onSelect = { cfg = cfg.copy(placa = it) },
                        supporting = if (cfg.placa != datos.placa) "Guarda y vuelve a leer: los " +
                            "pines de la lista son todavía los de ${nombrePlaca(datos.placa ?: "heltec")}."
                        else null,
                    )
                }
            }
        }

        item {
            SectionCard(
                title = "Uso del puerto RS-485",
                subtitle = "El puerto es uno: o el nodo pregunta a sus sensores (Modbus), " +
                    "o escucha a un equipo y reenvía lo que dice (túnel). Las dos cosas a " +
                    "la vez no pueden ser.",
            ) {
                ChoiceRow(
                    label = "Modo",
                    options = ModoPuerto.entries,
                    selected = cfg.modo,
                    labelOf = { it.label },
                    onSelect = { cfg = cfg.copy(modo = it) },
                    supporting = when (cfg.modo) {
                        ModoPuerto.MODBUS -> "Lee los registros de sus canales y los envía " +
                            "por la malla."
                        ModoPuerto.TUNEL -> "Reenvía cada trama del bus tal cual, para equipos " +
                            "sin driver todavía (la cámara). Los canales Modbus se conservan " +
                            "pero no se leen."
                        ModoPuerto.OFF -> "No toca el bus."
                    },
                )
                if (cfg.modo == ModoPuerto.TUNEL) {
                    ChoiceRow(
                        label = "Velocidad del equipo",
                        options = BAUDIOS,
                        selected = cfg.tunelBaudios,
                        labelOf = { "$it" },
                        onSelect = { cfg = cfg.copy(tunelBaudios = it) },
                    )
                    EnteroInput(
                        label = "Destino de las tramas",
                        valor = cfg.tunelDestino,
                        rango = 1..65535,
                        ayuda = "65535 = cualquier router (lo normal). Otro número, un " +
                            "nodo concreto de la malla.",
                    ) { cfg = cfg.copy(tunelDestino = it) }
                }
            }
        }

        if (cfg.modo == ModoPuerto.MODBUS) {
            item {
                SectionCard(title = "Bus Modbus") {
                    ChoiceRow(
                        label = "Velocidad del bus",
                        options = BAUDIOS,
                        selected = cfg.baudios,
                        labelOf = { "$it" },
                        onSelect = { cfg = cfg.copy(baudios = it) },
                    )
                    EnteroInput("Leer los sensores cada (s)", cfg.muestreoS, 1..3600,
                        "Lo que tarda en enterarse el nodo de un cambio.") {
                        cfg = cfg.copy(muestreoS = it)
                    }
                    EnteroInput("Enviar por radio cada (s)", cfg.intervaloS, 5..86400,
                        "Lo ordinario. Una alarma de umbral sale en el acto.") {
                        cfg = cfg.copy(intervaloS = it)
                    }
                    EnteroInput("Bytes por trama", cfg.presupuesto, 4..46,
                        "46 es el máximo de la malla. Menos, para probar cómo reparte.") {
                        cfg = cfg.copy(presupuesto = it)
                    }
                }
            }
        }

        item {
            SectionCard(
                title = "Canales (${cfg.canales.size} de ${cfg.maxCanales})",
                subtitle = "Toca un canal para cambiarlo. El valor de la derecha es la " +
                    "última lectura del nodo (pulsa Leer valores para refrescarla).",
            ) {
                if (cfg.canales.isEmpty()) {
                    Text(
                        if (cfg.v3) "Ningún canal todavía. Una plantilla da un punto de partida."
                        else "Ningún canal todavía.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                cfg.canales.sortedBy { it.canal }.forEach { c ->
                    val l = lecturas?.de(c.canal)
                    // Un canal Modbus solo se lee con el puerto en Modbus; los
                    // locales (pines, GPS, el propio nodo) se leen siempre.
                    val leido = c.fuente != Fuente.MODBUS || cfg.modo == ModoPuerto.MODBUS
                    val (texto, sev) = when {
                        l == null || !leido -> "—" to Severity.NEUTRAL
                        l.error != null -> l.textoError() to Severity.DANGER
                        l.sinLectura -> "sin lectura" to Severity.NEUTRAL
                        else -> l.texto() to (if (l.alarma) Severity.WARN else Severity.OK)
                    }
                    DataRow(
                        label = "${c.canal} · ${c.tipo}",
                        value = texto,
                        severity = sev,
                        supporting = c.resumen(cfg.placa),
                        onClick = { esNuevo = false; editando = c },
                    )
                }
                Spacer(Modifier.height(Sp.xs))
                Row {
                    ActionButton(
                        "Añadir canal",
                        enabled = cfg.canales.size < cfg.maxCanales && cfg.tipos.isNotEmpty(),
                        modifier = Modifier.weight(1f),
                    ) {
                        val libre = (1..254).first { n -> cfg.canales.none { it.canal == n } }
                        esNuevo = true
                        editando = Canal(canal = libre, tipo = cfg.tipos.firstOrNull() ?: "temp")
                    }
                    if (cfg.v3) {
                        Spacer(Modifier.width(Sp.xs))
                        ActionButton("Plantilla", modifier = Modifier.weight(1f)) {
                            verPlantillas = true
                        }
                    }
                }
            }
        }

        if (cfg.v3) {
            item {
                SectionCard(
                    title = "Nodo dormido",
                    subtitle = "Para el collar: despierta cada cierto tiempo, manda todos sus " +
                        "canales y vuelve a dormir. Un router no puede dormir.",
                ) {
                    SwitchRow(
                        "Dormir entre envíos",
                        cfg.cicloS > 0,
                        supporting = "Apagado: siempre despierto, como cualquier nodo.",
                    ) { cfg = cfg.copy(cicloS = if (it) 900 else 0) }
                    if (cfg.cicloS > 0) {
                        EnteroInput("Despierta cada (s)", cfg.cicloS, 300..86400,
                            "De 5 min a 1 día. La plataforma lo da por caído si faltan 2 ciclos.") {
                            cfg = cfg.copy(cicloS = it)
                        }
                        EnteroInput("Ventana de configuración (s)", cfg.ventanaS, 60..3600,
                            "Lo que se queda despierto y enlazable tras pulsar PRG.") {
                            cfg = cfg.copy(ventanaS = it)
                        }
                        NoticeCard(
                            title = "Así se comporta",
                            body = "No repite la malla: hacen falta repetidores fijos que cubran " +
                                "la zona. Fuera de la ventana no tiene radio, WiFi ni Bluetooth: " +
                                "para volver a conectar con la app, pulsa PRG en el nodo. Las " +
                                "salidas no se mantienen mientras duerme.",
                            severity = Severity.NEUTRAL,
                        )
                    }
                }
            }
        }

        if (cfg.v3 && hayGps) {
            item {
                SectionCard(
                    title = "Receptor GPS",
                    subtitle = "Lo comparten todos los canales GPS. No cabe en la placa base.",
                ) {
                    EnteroInput("Pin RX (lo que manda el GPS)", cfg.gpsRx, 0..48,
                        "GPIO del Heltec. Por defecto, 47.") { cfg = cfg.copy(gpsRx = it) }
                    EnteroInput("Pin TX", cfg.gpsTx, 0..48,
                        "GPIO del Heltec. Por defecto, 48.") { cfg = cfg.copy(gpsTx = it) }
                    ChoiceRow(
                        label = "Velocidad del GPS",
                        options = BAUDIOS,
                        selected = cfg.gpsBaudios,
                        labelOf = { "$it" },
                        onSelect = { cfg = cfg.copy(gpsBaudios = it) },
                    )
                    EnteroInput("Espera del fix al despertar (s)", cfg.gpsEsperaS, 0..600,
                        "Pasado este tiempo, envía sin posición.") {
                        cfg = cfg.copy(gpsEsperaS = it)
                    }
                    lecturas?.gpsFix?.let { fix ->
                        DataRow(
                            label = "Ahora",
                            value = if (fix) "con posición · ${lecturas.gpsSats} satélites"
                            else "sin posición · ${lecturas.gpsSats} satélites",
                            severity = if (fix) Severity.OK else Severity.WARN,
                        )
                    }
                }
            }
        }

        item {
            Column {
                ActionButton(
                    "Guardar en el nodo",
                    emphasis = ActionEmphasis.PRIMARY,
                    enabled = hayCambios && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { vm.saveDatos(cfg) }
                Spacer(Modifier.height(Sp.xs))
                Row {
                    ActionButton("Leer valores", enabled = !busy,
                        modifier = Modifier.weight(1f)) { vm.readLecturas() }
                    Spacer(Modifier.width(Sp.xs))
                    ActionButton("Descartar", enabled = hayCambios,
                        modifier = Modifier.weight(1f)) { cfg = datos; revisar = null }
                }
                if (lecturas != null && cfg.modo == ModoPuerto.MODBUS) {
                    Spacer(Modifier.height(Sp.xs))
                    Text(
                        "Bus: ${lecturas.modbusOk} lecturas bien, ${lecturas.modbusFallos} " +
                            "fallidas · ${lecturas.tramas} tramas enviadas",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        item { Spacer(Modifier.height(Sp.xs)) }
    }

    if (verPlantillas) {
        AlertDialog(
            onDismissRequest = { verPlantillas = false },
            title = { Text("Empezar desde una plantilla") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    Text(
                        "Sustituye los canales del borrador. No se manda nada al nodo hasta " +
                            "que pulses Guardar.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(Sp.xs))
                    Plantillas.todas.forEach { p ->
                        DataRow(
                            label = p.nombre,
                            value = "",
                            supporting = p.descripcion,
                            onClick = {
                                cfg = p.aplica(cfg)
                                revisar = p.revisar
                                verPlantillas = false
                            },
                        )
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { verPlantillas = false }) { Text("Cancelar") } },
        )
    }

    editando?.let { inicial ->
        EditorCanal(
            inicial = inicial,
            cfg = cfg,
            ocupados = cfg.canales.map { it.canal }.toSet() - (if (esNuevo) emptySet() else setOf(inicial.canal)),
            esNuevo = esNuevo,
            onGuardar = { nuevo ->
                val resto = if (esNuevo) cfg.canales else cfg.canales.filter { it.canal != inicial.canal }
                cfg = cfg.copy(canales = (resto + nuevo).sortedBy { it.canal })
                editando = null
            },
            onBorrar = {
                cfg = cfg.copy(canales = cfg.canales.filter { it.canal != inicial.canal })
                editando = null
            },
            onCerrar = { editando = null },
        )
    }
}

/** Entero con su rango, que solo cambia el borrador cuando el valor es valido. */
@Composable
private fun EnteroInput(label: String, valor: Int, rango: IntRange, ayuda: String,
                        onValido: (Int) -> Unit) {
    var texto by remember(valor) { mutableStateOf(valor.toString()) }
    val n = texto.toIntOrNull()
    val ok = n != null && n in rango
    NumberInput(
        label = label,
        value = texto,
        onChange = { texto = it; it.toIntOrNull()?.takeIf { v -> v in rango }?.let(onValido) },
        range = "${rango.first} a ${rango.last}. $ayuda",
        decimals = false,
        signed = false,
        isError = !ok,
        errorText = if (ok) null else "Entre ${rango.first} y ${rango.last}",
    )
}

/** Tipo que corresponde a una fuente, conservando el actual cuando vale. */
private fun tipoPara(fuente: Fuente, actual: String, magnitud: String?, tipos: List<String>): String =
    when (fuente) {
        Fuente.DIN -> "din"
        Fuente.DOUT -> "dout"
        Fuente.SISTEMA, Fuente.GPS -> tipoDeMagnitud(magnitud) ?: actual
        else -> if (actual in TIPOS_COMPUESTOS || actual == "din" || actual == "dout")
            tipos.firstOrNull { it !in TIPOS_COMPUESTOS && it != "din" && it != "dout" } ?: actual
        else actual
    }

/**
 * Editor de un canal. Valida con los MISMOS rangos que el firmware
 * (data_node.cpp, canalDesdeJson y coherente): lo que el nodo rechazaria, la
 * app no deja ni mandarlo. El nodo valida otra vez igualmente.
 */
@Composable
private fun EditorCanal(
    inicial: Canal,
    cfg: DatosConfig,
    ocupados: Set<Int>,
    esNuevo: Boolean,
    onGuardar: (Canal) -> Unit,
    onBorrar: () -> Unit,
    onCerrar: () -> Unit,
) {
    val tipos = cfg.tipos
    var canal by remember { mutableStateOf(inicial.canal.toString()) }
    var fuente by remember { mutableStateOf(inicial.fuente) }
    var tipo by remember { mutableStateOf(inicial.tipo) }
    var esclavo by remember { mutableStateOf(inicial.esclavo.toString()) }
    var fn by remember { mutableStateOf(inicial.fn) }
    var reg by remember { mutableStateOf(inicial.reg.toString()) }
    var nregs by remember { mutableStateOf(inicial.nregs) }
    var signo by remember { mutableStateOf(inicial.signo) }
    var x by remember { mutableStateOf(Canal.fmtNum(inicial.x)) }
    var per by remember { mutableStateOf(inicial.per.toString()) }
    var db by remember { mutableStateOf(Canal.fmtNum(inicial.db)) }
    var prio by remember { mutableStateOf(inicial.prio) }
    var umbral by remember { mutableStateOf(inicial.umbral ?: "ninguno") }
    var limite by remember { mutableStateOf(inicial.limite?.let(Canal::fmtNum) ?: "") }
    var hist by remember { mutableStateOf(Canal.fmtNum(inicial.hist)) }
    var alarma by remember { mutableStateOf(inicial.alarma) }
    var pin by remember { mutableStateOf(inicial.pin) }
    var pullup by remember { mutableStateOf(inicial.pullup) }
    var invertir by remember { mutableStateOf(inicial.invertir) }
    var sigue by remember { mutableStateOf(inicial.sigue) }
    var lazo by remember { mutableStateOf(inicial.shunt > 0) }
    var shunt by remember { mutableStateOf(Canal.fmtNum(if (inicial.shunt > 0) inicial.shunt else 150.0)) }
    var a4 by remember { mutableStateOf(inicial.a4?.let(Canal::fmtNum) ?: "") }
    var a20 by remember { mutableStateOf(inicial.a20?.let(Canal::fmtNum) ?: "") }
    var magnitud by remember { mutableStateOf(inicial.magnitud) }
    var baseLat by remember { mutableStateOf(inicial.baseLat?.toString() ?: "") }
    var baseLon by remember { mutableStateOf(inicial.baseLon?.toString() ?: "") }

    val nCanal = canal.toIntOrNull()
    val errCanal = when {
        nCanal == null || nCanal !in 1..254 -> "Entre 1 y 254"
        nCanal in ocupados -> "Ya hay un canal $nCanal"
        else -> null
    }
    val compuesto = tipo in TIPOS_COMPUESTOS
    val digital = fuente == Fuente.DIN || fuente == Fuente.DOUT
    val nEsclavo = esclavo.toIntOrNull()?.takeIf { it in 1..247 }
    val nReg = reg.toIntOrNull()?.takeIf { it in 0..65535 }
    val nX = x.toDoubleOrNull()?.takeIf { it != 0.0 && kotlin.math.abs(it) <= 1e6 }
    val nPer = per.toIntOrNull()?.takeIf { it in 0..86400 }
    val nDb = db.toDoubleOrNull()?.takeIf { it >= 0 }
    val conUmbral = umbral != "ninguno" && !compuesto
    val nLimite = limite.toDoubleOrNull()
    val nHist = hist.toDoubleOrNull()?.takeIf { it >= 0 }
    val nShunt = shunt.toDoubleOrNull()?.takeIf { it > 0 && it <= 10000 }
    val nA4 = a4.toDoubleOrNull()
    val nA20 = a20.toDoubleOrNull()?.takeIf { it != nA4 }
    val nLat = baseLat.toDoubleOrNull()?.takeIf { it in -90.0..90.0 }
    val nLon = baseLon.toDoubleOrNull()?.takeIf { it in -180.0..180.0 }
    val pinesValidos = (cfg.pines[fuente.wire].orEmpty() + listOfNotNull(inicial.pin.takeIf {
        inicial.fuente == fuente
    })).distinct().sorted()

    // El selector ensena el primer pin admitido mientras no se toque: ese es el que vale
    val pinEf = pin ?: pinesValidos.firstOrNull()
    val fuenteOk = when (fuente) {
        Fuente.MODBUS -> nEsclavo != null && nReg != null && nX != null
        Fuente.DIN -> pinEf != null
        Fuente.DOUT -> pinEf != null && sigue != nCanal
        Fuente.PULSOS -> pinEf != null && nX != null
        Fuente.ADC -> pinEf != null && (if (lazo) nShunt != null && nA4 != null && nA20 != null else nX != null)
        Fuente.SISTEMA -> magnitud != null
        Fuente.GPS -> magnitud != null && (magnitud != "distancia" || (nLat != null && nLon != null))
    }
    val valido = errCanal == null && (tipo in tipos || fuente == Fuente.SISTEMA || fuente == Fuente.GPS) &&
        fuenteOk && nPer != null && (digital || compuesto || nDb != null) && nHist != null &&
        (!conUmbral || nLimite != null)

    fun cambiaFuente(f: Fuente) {
        fuente = f
        if (f == Fuente.SISTEMA || f == Fuente.GPS) {
            val propias = MAGNITUDES[f].orEmpty().map { it.first }
            if (magnitud !in propias) magnitud = propias.firstOrNull()
        }
        tipo = tipoPara(f, tipo, magnitud, tipos)
        if (pin !in cfg.pines[f.wire].orEmpty()) pin = cfg.pines[f.wire].orEmpty().firstOrNull()
    }

    AlertDialog(
        onDismissRequest = onCerrar,
        title = { Text(if (esNuevo) "Canal nuevo" else "Canal ${inicial.canal}") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                NumberInput("Número de canal", canal, { canal = it }, "1 a 254, único en el nodo",
                    decimals = false, signed = false, isError = errCanal != null, errorText = errCanal)
                if (cfg.v3) {
                    ChoiceRow("De dónde sale el valor", Fuente.entries, fuente, { it.label },
                        { cambiaFuente(it) })
                }

                when (fuente) {
                    Fuente.SISTEMA, Fuente.GPS -> {
                        val opciones = MAGNITUDES[fuente].orEmpty().map { it.first }
                        ChoiceRow("Qué mide", opciones, magnitud ?: opciones.first(), { it }, {
                            magnitud = it
                            tipo = tipoPara(fuente, tipo, it, tipos)
                        }, supporting = "El tipo de valor lo fija la magnitud: $tipo.")
                    }
                    Fuente.DIN, Fuente.DOUT -> Unit
                    else -> {
                        val propios = tipos.filter { it !in TIPOS_COMPUESTOS }
                        ChoiceRow("Tipo de valor", propios, tipo, { it }, { tipo = it },
                            supporting = "Fija la unidad y la resolución con que viaja el valor.")
                    }
                }

                if (fuente.usaPin) {
                    if (pinesValidos.isEmpty()) {
                        Text(
                            "El nodo no admite ningún pin libre para esta fuente con la placa " +
                                "${nombrePlaca(cfg.placa ?: "heltec")}.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.error,
                        )
                    } else {
                        ChoiceRow("Pin", pinesValidos, pin ?: pinesValidos.first(),
                            { nombrePin(it, cfg.placa) }, { pin = it })
                    }
                }

                when (fuente) {
                    Fuente.MODBUS -> {
                        NumberInput("Dirección Modbus del sensor", esclavo, { esclavo = it }, "1 a 247",
                            decimals = false, signed = false, isError = nEsclavo == null)
                        ChoiceRow("Tipo de registro", listOf(4, 3), fn,
                            { if (it == 4) "Input (fn 4)" else "Holding (fn 3)" }, { fn = it })
                        NumberInput("Registro", reg, { reg = it }, "0 a 65535, como dice el manual del sensor",
                            decimals = false, signed = false, isError = nReg == null)
                        ChoiceRow("Tamaño", listOf(1, 2), nregs,
                            { if (it == 1) "16 bits" else "32 bits (2 registros)" }, { nregs = it })
                        SwitchRow("El registro tiene signo", signo,
                            supporting = "Temperaturas bajo cero, por ejemplo.") { signo = it }
                        NumberInput("Escala", x, { x = it },
                            "Valor físico = registro × escala. Un sensor que da décimas: 0.1",
                            isError = nX == null, errorText = if (nX == null) "No puede ser 0" else null)
                    }
                    Fuente.DIN -> {
                        SwitchRow("Contacto seco a masa", pullup,
                            supporting = "Encendido: cerrado vale 1. Apagado: la entrada es una " +
                                "señal de tensión y nivel alto vale 1.") { pullup = it }
                        SwitchRow("Invertir", invertir) { invertir = it }
                    }
                    Fuente.DOUT -> {
                        SwitchRow("Invertir", invertir,
                            supporting = "El relé se activa con el pin a 0.") { invertir = it }
                        val otros = listOf<Int?>(null) + ocupados.filter { it != nCanal }.sorted()
                        ChoiceRow("Sigue la alarma de", otros, sigue, { it?.let { n -> "canal $n" } ?: "ninguno" },
                            { sigue = it },
                            supporting = "Regla local: la salida se activa mientras ese canal esté en " +
                                "alarma, sin Internet. Por ejemplo, regar con el suelo seco.")
                    }
                    Fuente.PULSOS -> {
                        SwitchRow("Contacto seco a masa", pullup) { pullup = it }
                        NumberInput("Valor por pulso", x, { x = it },
                            "0,2 mm de lluvia por vuelco, 1 L por pulso… El nodo manda el acumulado.",
                            isError = nX == null, errorText = if (nX == null) "No puede ser 0" else null)
                    }
                    Fuente.ADC -> {
                        ChoiceRow("Señal", listOf(false, true), lazo,
                            { if (it) "4-20 mA" else "Tensión" }, { lazo = it })
                        if (lazo) {
                            NumberInput("Resistencia de medida (Ω)", shunt, { shunt = it },
                                "La del lazo. En la placa base, 150", signed = false,
                                isError = nShunt == null)
                            NumberInput("Valor a 4 mA", a4, { a4 = it }, "En unidades físicas",
                                isError = nA4 == null)
                            NumberInput("Valor a 20 mA", a20, { a20 = it },
                                "En unidades físicas. Menos de 3,6 mA es cable cortado, no un 0.",
                                isError = nA20 == null,
                                errorText = if (nA20 == null) "Distinto del de 4 mA" else null)
                        } else {
                            NumberInput("Valor por mV en el pin", x, { x = it },
                                "Incluye el divisor: con 1:11 y mV a la salida, 11",
                                isError = nX == null, errorText = if (nX == null) "No puede ser 0" else null)
                        }
                    }
                    Fuente.GPS -> if (magnitud == "distancia") {
                        NumberInput("Latitud del centro", baseLat, { baseLat = it },
                            "Grados decimales, -90 a 90", isError = nLat == null)
                        NumberInput("Longitud del centro", baseLon, { baseLon = it },
                            "Grados decimales, -180 a 180", isError = nLon == null)
                        Text(
                            "Geovalla: pon umbral alto con el radio en metros como límite.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Fuente.SISTEMA -> Unit
                }

                NumberInput("Enviar al menos cada (s)", per, { per = it },
                    "0 a 86400. 0 = solo cuando cambie", decimals = false, signed = false,
                    isError = nPer == null)
                if (!digital && !compuesto) {
                    NumberInput("Cambio que fuerza envío", db, { db = it },
                        "En unidades físicas. 0 = solo por tiempo", signed = false, isError = nDb == null)
                }
                ChoiceRow("Prioridad", PRIORIDADES, prio, { it }, { prio = it })
                if (!compuesto) {
                    ChoiceRow("Umbral", listOf("ninguno", "alto", "bajo"), umbral, { it }, { umbral = it },
                        supporting = "Se evalúa en el propio nodo: avisa aunque no haya Internet.")
                }
                if (conUmbral) {
                    NumberInput("Límite", limite, { limite = it }, "En unidades físicas",
                        isError = nLimite == null, errorText = if (nLimite == null) "Obligatorio" else null)
                    NumberInput("Histéresis", hist, { hist = it },
                        "Cuánto tiene que volver para dar la alarma por terminada", signed = false,
                        isError = nHist == null)
                    ChoiceRow("Prioridad de la alarma", PRIORIDADES, alarma, { it }, { alarma = it },
                        supporting = "Crítica puede usar la reserva de emergencias de la radio.")
                }
            }
        },
        confirmButton = {
            TextButton(enabled = valido, onClick = {
                onGuardar(inicial.copy(
                    canal = nCanal!!, tipo = tipo, fuente = fuente,
                    esclavo = nEsclavo ?: inicial.esclavo, fn = fn, reg = nReg ?: inicial.reg,
                    nregs = nregs, signo = signo, x = nX ?: 1.0, per = nPer!!,
                    db = if (digital) 1.0 else if (compuesto) 0.0 else nDb!!, prio = prio,
                    umbral = if (conUmbral) umbral else null,
                    limite = if (conUmbral) nLimite else null,
                    hist = nHist ?: 0.0, alarma = alarma,
                    pin = if (fuente.usaPin) pinEf else null,
                    pullup = pullup, invertir = invertir,
                    sigue = if (fuente == Fuente.DOUT) sigue else null,
                    shunt = if (fuente == Fuente.ADC && lazo) nShunt!! else 0.0,
                    a4 = if (fuente == Fuente.ADC && lazo) nA4 else null,
                    a20 = if (fuente == Fuente.ADC && lazo) nA20 else null,
                    magnitud = if (fuente == Fuente.SISTEMA || fuente == Fuente.GPS) magnitud else null,
                    baseLat = if (magnitud == "distancia" && fuente == Fuente.GPS) nLat else null,
                    baseLon = if (magnitud == "distancia" && fuente == Fuente.GPS) nLon else null,
                ))
            }) { Text("Aceptar") }
        },
        dismissButton = {
            Row {
                if (!esNuevo) TextButton(onClick = onBorrar) { Text("Quitar") }
                TextButton(onClick = onCerrar) { Text("Cancelar") }
            }
        },
    )
}
