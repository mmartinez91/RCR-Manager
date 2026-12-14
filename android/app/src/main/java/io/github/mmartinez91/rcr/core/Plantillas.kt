package io.github.mmartinez91.rcr.core

/**
 * Plantillas por caso de uso (docs/datos-genericos.md §6): listas de
 * canales de partida que el instalador ajusta. No hay nada especial en el
 * firmware: aplicar una plantilla cambia el BORRADOR de la pestana Datos, y se
 * manda con Guardar como cualquier otro cambio.
 *
 * Los pines salen de lo que el propio nodo admite (datos.pines), con
 * preferencia por los del cableado de la placa base rev. A cuando la placa es
 * esa. Si el nodo no admite ninguno, el canal se queda sin pin y el nodo lo
 * rechaza al guardar: mejor eso que inventarse un pin.
 */
data class Plantilla(
    val nombre: String,
    val descripcion: String,
    /** Lo que el instalador tiene que revisar antes de guardar. */
    val revisar: String,
    val aplica: (DatosConfig) -> DatosConfig,
)

object Plantillas {

    private fun pin(cfg: DatosConfig, fuente: Fuente, base: Int, heltec: Int): Int? {
        val validos = cfg.pines[fuente.wire].orEmpty()
        val preferido = if (cfg.placa == "base_a") base else heltec
        return if (preferido in validos) preferido else validos.firstOrNull()
    }

    private val agricultura = Plantilla(
        nombre = "Agricultura: riego y cultivo",
        descripcion = "Humedad, temperatura y conductividad del suelo por Modbus; pluviómetro; " +
            "nivel del depósito por 4-20 mA; relé de riego que se activa con el suelo seco; " +
            "batería.",
        revisar = "Dirección y registros del sensor de suelo, la escala del depósito (0 a " +
            "3000 mm) y el umbral de riego (18 %).",
    ) { cfg ->
        cfg.copy(
            modo = ModoPuerto.MODBUS,
            intervaloS = 900,
            canales = listOf(
                Canal(1, "suelo", esclavo = 1, reg = 0, x = 0.1, per = 900, db = 2.0,
                    umbral = "bajo", limite = 18.0, hist = 3.0, alarma = "aviso"),
                Canal(2, "temp", esclavo = 1, reg = 1, signo = true, x = 0.1, per = 900, db = 0.5),
                Canal(3, "ec", esclavo = 1, reg = 2, per = 1800, db = 100.0),
                Canal(4, "nivel", fuente = Fuente.PULSOS, pin = pin(cfg, Fuente.PULSOS, 2, 38),
                    x = 0.2, per = 900),
                Canal(5, "nivel", fuente = Fuente.ADC, pin = pin(cfg, Fuente.ADC, 200, 4),
                    shunt = 150.0, a4 = 0.0, a20 = 3000.0, per = 900, db = 50.0,
                    umbral = "bajo", limite = 300.0, hist = 100.0, alarma = "aviso"),
                Canal(6, "dout", fuente = Fuente.DOUT, pin = pin(cfg, Fuente.DOUT, 100, 39),
                    sigue = 1, per = 900, db = 1.0),
                Canal(7, "mv", fuente = Fuente.SISTEMA, magnitud = "bateria_mv",
                    per = 3600, db = 100.0),
            ),
        )
    }

    private val collar = Plantilla(
        nombre = "Ganadería extensiva: collar",
        descripcion = "Posición GPS, geovalla de 2,5 km alrededor de la base, velocidad y " +
            "batería. El nodo duerme y despierta cada 15 min.",
        revisar = "El CENTRO de la geovalla: la plantilla trae el del ejemplo del contrato, " +
            "no el de esta finca. Y que el collar no repite la malla: hacen falta " +
            "repetidores fijos que cubran el pasto.",
    ) { cfg ->
        cfg.copy(
            modo = ModoPuerto.OFF,
            gpsRx = 47, gpsTx = 48, gpsBaudios = 9600, gpsEsperaS = 60,
            cicloS = 900, ventanaS = 600,
            canales = listOf(
                Canal(1, "pos", fuente = Fuente.GPS, magnitud = "posicion", per = 900),
                Canal(2, "dist", fuente = Fuente.GPS, magnitud = "distancia",
                    baseLat = 38.4612345, baseLon = -0.7012345, per = 900,
                    umbral = "alto", limite = 2500.0, hist = 200.0, alarma = "critica"),
                Canal(3, "vel", fuente = Fuente.GPS, magnitud = "velocidad", per = 900),
                Canal(4, "pct", fuente = Fuente.SISTEMA, magnitud = "bateria_pct", per = 900,
                    umbral = "bajo", limite = 20.0, hist = 5.0, alarma = "aviso"),
            ),
        )
    }

    private val camara = Plantilla(
        nombre = "Cámara térmica autónoma",
        descripcion = "Contacto de alarma de la cámara (crítico), batería de 12 V con aviso " +
            "por debajo de 11,5 V, tensión del panel y temperatura de la caja. El RS-485 " +
            "queda en túnel para la salida de datos de la cámara.",
        revisar = "El divisor de la batería y del panel: en la placa base es 1:11 en las " +
            "dos; en una Heltec suelta, el que se haya montado.",
    ) { cfg ->
        val base = cfg.placa == "base_a"
        cfg.copy(
            modo = ModoPuerto.TUNEL,
            tunelBaudios = 9600,
            tunelDestino = 65535,
            canales = listOf(
                Canal(1, "din", fuente = Fuente.DIN, pin = pin(cfg, Fuente.DIN, 2, 40),
                    pullup = true, per = 3600, db = 1.0,
                    umbral = "alto", limite = 0.5, alarma = "critica"),
                Canal(2, "mv", fuente = Fuente.ADC, pin = pin(cfg, Fuente.ADC, 201, 5),
                    x = if (base) 11.0 else 6.0, per = 1800, db = 200.0,
                    umbral = "bajo", limite = 11500.0, hist = 300.0, alarma = "aviso"),
                Canal(3, "mv", fuente = Fuente.ADC, pin = pin(cfg, Fuente.ADC, 202, 3),
                    x = 11.0, per = 1800, db = 500.0),
                Canal(4, "temp", fuente = Fuente.SISTEMA, magnitud = "temp_interna", per = 3600,
                    db = 3.0, umbral = "alto", limite = 70.0, hist = 5.0, alarma = "aviso"),
            ),
        )
    }

    val todas = listOf(agricultura, collar, camara)
}
