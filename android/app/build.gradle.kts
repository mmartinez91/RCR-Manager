import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

val PLATAFORMA_PRODUCCION = "https://rcr.example.invalid"

// plataforma.url  = https://192.168.0.130:9443
// plataforma.ca   = ../platform/data/banco-tls/ca.crt   (relativa a android/)
// Solo afectan a la debug. Con plataforma.ca, la debug confia ADEMAS en esa
// CA (la del banco, platform/tools/banco-https.js); el resto sigue igual.
val localProps = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val plataformaUrl: String = localProps.getProperty("plataforma.url")
    ?.trim()?.trimEnd('/') ?: PLATAFORMA_PRODUCCION
val plataformaCa: File? = localProps.getProperty("plataforma.ca")
    ?.let { rootProject.file(it.trim()) }?.takeIf { it.isFile }
val bancoResDir = layout.buildDirectory.dir("generated/banco-res").get().asFile

if (plataformaCa != null) {
    // Recursos generados, no versionados: la CA y una config de red que la
    // admite como ancla ademas de las del sistema. Pisa la de src/main solo
    // en la debug (mismo nombre de recurso, srcDir de la variante).
    File(bancoResDir, "raw").mkdirs()
    plataformaCa.copyTo(File(bancoResDir, "raw/banco_ca.crt"), overwrite = true)
    File(bancoResDir, "xml").mkdirs()
    File(bancoResDir, "xml/network_security_config.xml").writeText(
        """
        <?xml version="1.0" encoding="utf-8"?>
        <network-security-config>
            <base-config cleartextTrafficPermitted="true">
                <trust-anchors>
                    <certificates src="system" />
                    <certificates src="@raw/banco_ca" />
                </trust-anchors>
            </base-config>
        </network-security-config>
        """.trimIndent()
    )
}

android {
    namespace = "io.github.mmartinez91.rcr"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.mmartinez91.rcr"
        // 26 (Android 8) es el suelo razonable: por debajo, el BLE del
        // sistema es lo bastante distinto como para necesitar codigo aparte,
        // y ya no queda nadie en campo con esos moviles.
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"
        buildConfigField("String", "PLATFORM_URL", "\"$PLATAFORMA_PRODUCCION\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            // Banco de pruebas: la debug puede apuntar a una plataforma local
            // (local.properties, que no se versiona). Sin la propiedad, a
            // produccion como la release.
            buildConfigField("String", "PLATFORM_URL", "\"${plataformaUrl}\"")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    if (plataformaCa != null) {
        sourceSets.getByName("debug").res.srcDir(bancoResDir)
    }
    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.activity.compose)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.osmdroid.android)

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    // Declarada, no transitiva: seis animaciones del rediseno se apoyan en
    // ella y una transitiva puede desaparecer en cualquier subida de foundation.
    implementation(libs.androidx.compose.animation)
    implementation(libs.androidx.compose.material.icons.extended)
    debugImplementation(libs.androidx.compose.ui.tooling)
}
