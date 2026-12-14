package io.github.mmartinez91.rcr.util

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Looper
import io.github.mmartinez91.rcr.core.FixSource
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow

/**
 * Una lectura de posicion lista para escribir en el nodo.
 *
 * `accM` es lo que la plataforma va a creerse para decidir cuanto se fia de la
 * estimacion del fuego, asi que se declara con cuidado (ver `average`).
 */
data class GpsFix(
    val lat: Double,
    val lon: Double,
    val altM: Double,
    val accM: Float,
    val samples: Int = 1,
    val source: FixSource = FixSource.PHONE_GPS,
) {
    val pretty: String get() = "%.7f, %.7f".format(lat, lon)
}

/**
 * GPS del movil, por LocationManager y no por Play Services.
 *
 * Dos razones: en el monte no hay red, asi que el fusionado de Google no
 * aporta nada sobre el GPS puro; y evita meter Google Play Services en una app
 * que si no no necesita ninguna dependencia de Google. En un movil sin GMS
 * (que existen y se usan en trabajo de campo) esta version sigue funcionando.
 */
class GpsReader(context: Context) {

    private val manager =
        context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager

    val available: Boolean
        get() = manager?.allProviders?.contains(LocationManager.GPS_PROVIDER) == true

    val gpsEnabled: Boolean
        get() = try {
            manager?.isProviderEnabled(LocationManager.GPS_PROVIDER) == true
        } catch (_: SecurityException) {
            false
        }

    /**
     * Flujo de lecturas crudas del GPS, una por segundo como maximo.
     * El llamante decide cuando parar; con `collect` dentro de un
     * `LaunchedEffect` se para solo al salir de la pantalla.
     */
    @SuppressLint("MissingPermission")
    fun stream(): Flow<GpsFix> = callbackFlow {
        val mgr = manager
        if (mgr == null) {
            close(IllegalStateException("este movil no expone el GPS"))
            return@callbackFlow
        }

        // android.location.LocationListener no tuvo metodos por defecto hasta
        // API 30. Compilando contra el SDK 35 parece que basta con
        // onLocationChanged, pero en un movil con Android 8..10 el sistema
        // llama a los otros tres y salta AbstractMethodError. Se implementan
        // los cuatro a proposito.
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                trySend(
                    GpsFix(
                        lat = location.latitude,
                        lon = location.longitude,
                        altM = if (location.hasAltitude()) location.altitude else 0.0,
                        accM = if (location.hasAccuracy()) location.accuracy else 999f,
                    )
                )
            }

            override fun onProviderEnabled(provider: String) {}

            override fun onProviderDisabled(provider: String) {
                close(IllegalStateException("el GPS esta apagado"))
            }

            @Deprecated("Necesaria por debajo de API 30")
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
        }

        try {
            mgr.requestLocationUpdates(
                LocationManager.GPS_PROVIDER, 1000L, 0f, listener, Looper.getMainLooper()
            )
        } catch (e: SecurityException) {
            close(e)
            return@callbackFlow
        }

        awaitClose { mgr.removeUpdates(listener) }
    }

    companion object {
        /** Por encima de esto la lectura no sirve para situar un poste. */
        const val MAX_USEFUL_ACC_M = 30f

        /** Muestras a partir de las cuales se considera promediado. */
        const val AVERAGE_SAMPLES = 8

        /**
         * Promedia lecturas ya recogidas.
         *
         * La precision declarada es la MEJOR de las muestras aceptadas, no la
         * media dividida por raiz de N. Promediar N lecturas de GPS no mejora
         * como raiz de N porque los errores dominantes (multitrayecto,
         * ionosfera, geometria de satelites) estan correlados entre lecturas
         * seguidas: dividir por raiz de N daria un numero bonito y falso, y la
         * plataforma se lo creeria para calcular la posicion de un fuego.
         *
         * Lo que si aporta promediar es quitarse el ruido del receptor y
         * detectar una lectura mala: si las muestras no se agrupan, se ve.
         */
        fun average(samples: List<GpsFix>): GpsFix? {
            val good = samples.filter { it.accM <= MAX_USEFUL_ACC_M }
            if (good.isEmpty()) return null
            val n = good.size
            return GpsFix(
                lat = good.sumOf { it.lat } / n,
                lon = good.sumOf { it.lon } / n,
                altM = good.sumOf { it.altM } / n,
                accM = good.minOf { it.accM },
                samples = n,
                source = if (n >= AVERAGE_SAMPLES) FixSource.AVERAGED else FixSource.PHONE_GPS,
            )
        }

        /** Dispersion de las muestras en metros: delata una lectura mala. */
        fun spreadM(samples: List<GpsFix>): Double {
            if (samples.size < 2) return 0.0
            val lat0 = samples.sumOf { it.lat } / samples.size
            val lon0 = samples.sumOf { it.lon } / samples.size
            return samples.maxOf { fix ->
                val dLat = (fix.lat - lat0) * 111_320.0
                val dLon = (fix.lon - lon0) * 111_320.0 *
                    Math.cos(Math.toRadians(lat0))
                Math.hypot(dLat, dLon)
            }
        }
    }
}

/** Rumbo leido por la brujula, ya corregido a norte geografico. */
data class Bearing(
    /** 0..360, norte GEOGRAFICO. */
    val trueDeg: Float,
    val magneticDeg: Float,
    val declinationDeg: Float,
    /** SensorManager.SENSOR_STATUS_ACCURACY_* */
    val accuracy: Int,
) {
    val needsCalibration: Boolean
        get() = accuracy == SensorManager.SENSOR_STATUS_ACCURACY_LOW ||
            accuracy == SensorManager.SENSOR_STATUS_UNRELIABLE
}

/**
 * Brujula para apuntar el eje optico de cada camara.
 *
 * El azimut que la plataforma usa para proyectar el pixel de la camara sobre
 * el terreno es respecto al norte GEOGRAFICO. La brujula del movil da el
 * magnetico, y en la peninsula hay entre 0 y 2 grados de diferencia hacia el
 * oeste. Dos grados a 5 km son 175 m de error en el punto del fuego, asi que
 * se corrige con GeomagneticField usando la posicion del poste.
 *
 * Hace falta la posicion para corregir: por eso en la app se fija primero la
 * posicion del nodo y despues se calibran las camaras.
 */
class CompassReader(context: Context) {

    private val manager = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    private val rotationSensor: Sensor? =
        manager?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)

    val available: Boolean get() = rotationSensor != null

    /**
     * Rumbo del BORDE SUPERIOR del movil, que es lo que se apunta al objetivo
     * sujetando el telefono en vertical. Sin el remapeo, `getOrientation`
     * devuelve el rumbo de la normal a la pantalla, que apunta al techo cuando
     * el movil esta en vertical: leerlo sin mas da un rumbo aleatorio.
     */
    fun stream(lat: Double, lon: Double, altM: Double): Flow<Bearing> = callbackFlow {
        val mgr = manager
        val sensor = rotationSensor
        if (mgr == null || sensor == null) {
            close(IllegalStateException("este movil no tiene brujula"))
            return@callbackFlow
        }

        val declination = GeomagneticField(
            lat.toFloat(), lon.toFloat(), altM.toFloat(), System.currentTimeMillis()
        ).declination

        val rotation = FloatArray(9)
        val remapped = FloatArray(9)
        val orientation = FloatArray(3)
        var accuracy = SensorManager.SENSOR_STATUS_ACCURACY_HIGH

        val listener = object : SensorEventListener {
            override fun onSensorChanged(event: SensorEvent) {
                if (event.sensor.type != Sensor.TYPE_ROTATION_VECTOR) return
                SensorManager.getRotationMatrixFromVector(rotation, event.values)
                SensorManager.remapCoordinateSystem(
                    rotation, SensorManager.AXIS_X, SensorManager.AXIS_Z, remapped
                )
                SensorManager.getOrientation(remapped, orientation)
                val magnetic = (Math.toDegrees(orientation[0].toDouble()).toFloat() + 360f) % 360f
                val trueDeg = (magnetic + declination + 360f) % 360f
                trySend(Bearing(trueDeg, magnetic, declination, accuracy))
            }

            override fun onAccuracyChanged(sensor: Sensor?, acc: Int) {
                accuracy = acc
            }
        }

        mgr.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_UI)
        awaitClose { mgr.unregisterListener(listener) }
    }
}
