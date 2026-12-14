package io.github.mmartinez91.rcr.platform

/**
 * Los roles de la plataforma, con el nombre que usa la gente.
 *
 * POR QUÉ HAY DOS NOMBRES PARA CADA ROL
 * En la base de datos son `owner`, `admin`, `operator`, `installer`, `viewer`,
 * y esos identificadores no se tocan: los usa `requireMinRole` del servidor y
 * cambiarlos sería una migración con RLS de por medio. Pero un técnico en un
 * poste no sabe qué es un "operator", y una app que le enseña eso le está
 * pidiendo que traduzca.
 *
 * Así que aquí se mapean a los cuatro papeles reales del negocio:
 *
 *   super-admin   personal de RCR. Ve todos los clientes.
 *   admin         administra SU cliente y nada más.
 *   técnico       instala y calibra en campo.
 *   usuario       mira.
 *
 * `operator` e `installer` caen los dos en "técnico" porque la diferencia
 * entre ellos —acusar alarmas y retirar nodos— no cambia nada de lo que la
 * app móvil hace. Si algún día lo cambia, se separan.
 */
enum class PlatformRole(
    val slug: String,
    val label: String,
    val rank: Int,
) {
    VIEWER("viewer", "Usuario", 1),
    INSTALLER("installer", "Técnico", 2),
    OPERATOR("operator", "Técnico", 3),
    ADMIN("admin", "Administrador", 4),
    OWNER("owner", "Propietario", 5),
    UNKNOWN("", "Sin rol", 0);

    /** Puede dar de alta placas y escribir la ficha de un nodo. */
    val canDeploy: Boolean get() = rank >= INSTALLER.rank

    /**
     * Puede leer la frase de paso custodiada en la plataforma.
     *
     * Admin o más, igual que en el servidor (escrow.js). Un técnico no la
     * necesita: ya lleva la de su red en el móvil. Y una frase es la red
     * entera, no un nodo: darla a todo el que instala convierte cada móvil
     * perdido en una red comprometida.
     */
    val canReadEscrow: Boolean get() = rank >= ADMIN.rank

    /** Puede crear redes en la plataforma. */
    val canCreateNetwork: Boolean get() = rank >= ADMIN.rank

    companion object {
        fun of(slug: String): PlatformRole =
            entries.firstOrNull { it.slug == slug && it != UNKNOWN } ?: UNKNOWN
    }
}

/**
 * Con quién se ha entrado: usuario, cliente y rol.
 *
 * `staff` es el super-admin de RCR. Se guarda aparte del rol a
 * propósito: el servidor le da rol `admin` DENTRO del cliente en el que
 * entra, así que por el rol solo no se distingue de un administrador del
 * propio cliente. Y la diferencia importa: cuando el personal de RCR
 * lee la frase de paso de un cliente, eso queda marcado como acceso del
 * proveedor en el registro que el cliente puede consultar.
 */
data class PlatformSession(
    val email: String,
    val tenantSlug: String,
    val tenantName: String,
    val role: PlatformRole,
    val staff: Boolean,
) {
    /** Lo que se enseña en la barra: "Ayuntamiento de X · Técnico". */
    val summary: String
        get() = buildString {
            append(tenantName.ifEmpty { tenantSlug })
            append(" · ")
            append(if (staff) "RCR (super-admin)" else role.label)
        }
}

/** Un cliente entre los que hay que elegir tras entrar. */
data class TenantChoice(
    val slug: String,
    val name: String,
    val role: PlatformRole,
)
