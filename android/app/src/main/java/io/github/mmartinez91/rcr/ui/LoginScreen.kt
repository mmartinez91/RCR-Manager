package io.github.mmartinez91.rcr.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import io.github.mmartinez91.rcr.ui.theme.Sp
import io.github.mmartinez91.rcr.ui.theme.RcrBlue
import io.github.mmartinez91.rcr.ui.theme.RcrBlueDeep
import io.github.mmartinez91.rcr.ui.theme.RcrBlueLight
import io.github.mmartinez91.rcr.ui.theme.RcrInk
import io.github.mmartinez91.rcr.ui.theme.RcrLoginBackgroundDark
import io.github.mmartinez91.rcr.ui.theme.RcrLoginBackgroundLight
import io.github.mmartinez91.rcr.ui.theme.RcrLoginPanelDark
import io.github.mmartinez91.rcr.ui.theme.RcrLoginPanelLight
import io.github.mmartinez91.rcr.ui.theme.RcrOrange
import io.github.mmartinez91.rcr.ui.theme.RcrYellow
import io.github.mmartinez91.rcr.vm.AppViewModel
import io.github.mmartinez91.rcr.vm.UiState

/** Puerta de entrada: cuenta RCR o trabajo local como invitado. */
@Composable
fun LoginScreen(state: UiState, vm: AppViewModel) = LoginScreenContent(
    state = state,
    onPickTenant = vm::platformPickTenant,
    onCancelLogin = vm::cancelPlatformLogin,
    onLogin = vm::platformLogin,
    onGuest = vm::continueAsGuest,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun LoginScreenContent(
    state: UiState,
    onPickTenant: (String) -> Unit,
    onCancelLogin: () -> Unit,
    onLogin: (String, String) -> Unit,
    onGuest: () -> Unit,
) {
    var email by rememberSaveable(state.platformUser) { mutableStateOf(state.platformUser) }
    var password by remember { mutableStateOf("") }
    var passwordVisible by rememberSaveable { mutableStateOf(false) }
    var tenantSlug by rememberSaveable { mutableStateOf("") }
    val working = state.busy != null
    val dark = isSystemInDarkTheme()
    val keyboardVisible = WindowInsets.isImeVisible
    val focusManager = LocalFocusManager.current
    val canLogin = email.isNotBlank() && password.isNotEmpty() && !working
    val entrar = {
        focusManager.clearFocus()
        onLogin(email.trim(), password)
    }
    val brandBlue = if (dark) RcrBlueLight else RcrBlueDeep
    val activeBlue = if (dark) RcrBlueLight else RcrBlue
    val pageBackground = if (dark) {
        RcrLoginBackgroundDark
    } else {
        RcrLoginBackgroundLight
    }
    val loginPanel = if (dark) RcrLoginPanelDark else RcrLoginPanelLight
    val fieldColors = OutlinedTextFieldDefaults.colors(
        focusedBorderColor = activeBlue,
        focusedLabelColor = brandBlue,
        cursorColor = RcrOrange,
        focusedLeadingIconColor = activeBlue,
        focusedTrailingIconColor = activeBlue,
    )

    // safeDrawing YA incluye el teclado. Antes se le sumaba imePadding() y el
    // teclado se descontaba dos veces: con el campo enfocado quedaba un hueco
    // de unos pocos dp y, sin scroll, todos los controles se aplastaban hasta
    // no dejar ver lo que se escribia. Ahora se descuenta una vez, y la
    // columna hace scroll: en un movil pequeno con el teclado abierto se
    // desplaza en lugar de comprimirse.
    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(
                    listOf(
                        RcrBlue.copy(alpha = if (dark) 0.42f else 0.34f),
                        pageBackground,
                        RcrOrange.copy(alpha = if (dark) 0.18f else 0.15f),
                    )
                )
            )
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        val alto = maxHeight
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                // Al menos el alto visible: asi el centrado vertical sigue
                // funcionando cuando el contenido cabe.
                .heightIn(min = alto),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = if (keyboardVisible) Arrangement.Top else Arrangement.Center,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 520.dp)
                    .fillMaxWidth()
                    .padding(
                        horizontal = Sp.l,
                        vertical = if (keyboardVisible) Sp.s else Sp.l,
                    ),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                if (!keyboardVisible) {
                    Text(
                        buildAnnotatedString {
                            withStyle(SpanStyle(color = brandBlue)) { append("RCR") }
                            append(" ")
                            withStyle(SpanStyle(color = RcrOrange)) { append("LoRa") }
                        },
                        style = MaterialTheme.typography.headlineLarge,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        "PLATFORM",
                        style = MaterialTheme.typography.titleMedium,
                        color = RcrYellow,
                        fontWeight = FontWeight.ExtraBold,
                        letterSpacing = MaterialTheme.typography.titleMedium.letterSpacing * 1.8f,
                        modifier = Modifier
                            .padding(top = Sp.hair)
                            .then(
                                if (dark) Modifier
                                else Modifier
                                    .background(RcrBlueDeep, MaterialTheme.shapes.small)
                                    .padding(horizontal = Sp.s, vertical = Sp.hair)
                            ),
                    )
                    Text(
                        "Configura, Conecta y despliega tus nodos desde el terreno.",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.padding(top = Sp.m, bottom = Sp.m),
                    )
                }

                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = MaterialTheme.shapes.extraLarge,
                    color = loginPanel,
                    contentColor = MaterialTheme.colorScheme.onSurface,
                    border = BorderStroke(
                        2.dp,
                        RcrBlue.copy(alpha = if (dark) 0.72f else 0.36f),
                    ),
                    tonalElevation = 0.dp,
                    shadowElevation = 10.dp,
                ) {
                    Column(Modifier.padding(if (keyboardVisible) Sp.m else Sp.l)) {
                        if (state.choosingTenant) {
                            Text("Elige una organización", style = MaterialTheme.typography.titleLarge)
                            Text(
                                "Tu cuenta tiene acceso a varios clientes.",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = Sp.hair, bottom = Sp.m),
                            )
                            state.tenantChoices.forEach { tenant ->
                                FilledTonalButton(
                                    onClick = { onPickTenant(tenant.slug) },
                                    enabled = !working,
                                    modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchMin),
                                    colors = ButtonDefaults.filledTonalButtonColors(
                                        containerColor = RcrBlue.copy(alpha = 0.14f),
                                        // brandBlue y no RcrBlueDeep: el
                                        // contenedor cambia con el tema y el texto no
                                        // cambiaba con el. En oscuro daba 1,36:1.
                                        contentColor = brandBlue,
                                    ),
                                ) {
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        horizontalAlignment = Alignment.Start,
                                    ) {
                                        Text(tenant.name.ifEmpty { tenant.slug })
                                        Text(tenant.role.label, style = MaterialTheme.typography.bodySmall)
                                    }
                                    Icon(Icons.AutoMirrored.Filled.ArrowForward, contentDescription = null)
                                }
                                Spacer(Modifier.height(Sp.xs))
                            }
                            OutlinedTextField(
                                value = tenantSlug,
                                onValueChange = {
                                    tenantSlug = it.lowercase()
                                        .filter { c -> c.isLetterOrDigit() || c == '-' }
                                },
                                label = { Text("Identificador del cliente") },
                                singleLine = true,
                                enabled = !working,
                                colors = fieldColors,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Button(
                                onClick = { onPickTenant(tenantSlug) },
                                enabled = tenantSlug.isNotEmpty() && !working,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = RcrOrange,
                                    contentColor = RcrInk,
                                ),
                                modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchMin)
                                    .padding(top = Sp.xs),
                            ) { Text("Continuar") }
                            FilledTonalButton(
                                onClick = onCancelLogin,
                                enabled = !working,
                                colors = ButtonDefaults.filledTonalButtonColors(
                                    containerColor = RcrBlue.copy(alpha = 0.14f),
                                    contentColor = brandBlue,
                                ),
                                modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchMin),
                            ) { Text("Volver") }
                        } else {
                            Text("Inicia sesión", style = MaterialTheme.typography.titleLarge)
                            if (!keyboardVisible) {
                                Text(
                                    "Accede a las redes y nodos de tu cuenta LoRa.",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(top = Sp.hair, bottom = Sp.m),
                                )
                            } else {
                                Spacer(Modifier.height(Sp.xs))
                            }
                            OutlinedTextField(
                                value = email,
                                onValueChange = { email = it },
                                label = { Text("Correo electrónico") },
                                leadingIcon = { Icon(Icons.Outlined.Person, contentDescription = null) },
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Email,
                                    imeAction = ImeAction.Next,
                                ),
                                keyboardActions = KeyboardActions(
                                    onNext = { focusManager.moveFocus(FocusDirection.Down) },
                                ),
                                singleLine = true,
                                enabled = !working,
                                colors = fieldColors,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(Sp.xs))
                            OutlinedTextField(
                                value = password,
                                onValueChange = { password = it },
                                label = { Text("Contraseña") },
                                leadingIcon = { Icon(Icons.Filled.Lock, contentDescription = null) },
                                trailingIcon = {
                                    IconButton(onClick = { passwordVisible = !passwordVisible }) {
                                        Icon(
                                            if (passwordVisible) Icons.Filled.VisibilityOff
                                            else Icons.Filled.Visibility,
                                            contentDescription = if (passwordVisible) {
                                                "Ocultar contraseña"
                                            } else {
                                                "Mostrar contraseña"
                                            },
                                        )
                                    }
                                },
                                visualTransformation = if (passwordVisible) {
                                    VisualTransformation.None
                                } else {
                                    PasswordVisualTransformation()
                                },
                                keyboardOptions = KeyboardOptions(
                                    keyboardType = KeyboardType.Password,
                                    imeAction = ImeAction.Done,
                                ),
                                keyboardActions = KeyboardActions(
                                    onDone = { if (canLogin) entrar() },
                                ),
                                singleLine = true,
                                enabled = !working,
                                colors = fieldColors,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Button(
                                onClick = { entrar() },
                                enabled = canLogin,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = RcrOrange,
                                    contentColor = RcrInk,
                                ),
                                modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchMin)
                                    .padding(top = Sp.m),
                            ) {
                                Text("Entrar en RCR")
                                Icon(
                                    Icons.AutoMirrored.Filled.ArrowForward,
                                    contentDescription = null,
                                    modifier = Modifier.padding(start = Sp.xs),
                                )
                            }

                            if (!keyboardVisible) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier.padding(vertical = Sp.m),
                                ) {
                                    HorizontalDivider(
                                        Modifier.weight(1f),
                                        color = RcrBlue.copy(alpha = 0.28f),
                                    )
                                    Surface(
                                        shape = CircleShape,
                                        color = RcrYellow,
                                        contentColor = RcrInk,
                                        modifier = Modifier.padding(horizontal = Sp.m),
                                    ) {
                                        Text("o", modifier = Modifier.padding(horizontal = Sp.xs))
                                    }
                                    HorizontalDivider(
                                        Modifier.weight(1f),
                                        color = RcrBlue.copy(alpha = 0.28f),
                                    )
                                }
                                FilledTonalButton(
                                    onClick = onGuest,
                                    enabled = !working,
                                    colors = ButtonDefaults.filledTonalButtonColors(
                                        containerColor = RcrBlue,
                                        contentColor = MaterialTheme.colorScheme.surface,
                                    ),
                                    modifier = Modifier.fillMaxWidth().heightIn(min = Sp.touchMin),
                                ) { Text("Continuar como invitado") }
                                Text(
                                    "El modo invitado mantiene el acceso local por Bluetooth y Wi‑Fi, " +
                                        "sin consultar datos de la plataforma.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.padding(top = Sp.xs),
                                )
                            }
                        }

                        if (working) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(Sp.xs),
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(top = Sp.m),
                            ) {
                                CircularProgressIndicator(
                                    Modifier.size(20.dp),
                                    color = RcrOrange,
                                    strokeWidth = 2.dp,
                                )
                                Text(state.busy.orEmpty(), style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                        state.error?.let { error ->
                            Surface(
                                color = MaterialTheme.colorScheme.errorContainer,
                                contentColor = MaterialTheme.colorScheme.onErrorContainer,
                                shape = MaterialTheme.shapes.medium,
                                modifier = Modifier.fillMaxWidth().padding(top = Sp.m),
                            ) {
                                Text(error, modifier = Modifier.padding(Sp.m))
                            }
                        }
                    }
                }
                if (!keyboardVisible) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(Sp.xs),
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(top = Sp.l),
                    ) {
                        Surface(shape = CircleShape, color = RcrYellow) {
                            Spacer(Modifier.size(7.dp))
                        }
                        Text(
                            "Red Civil Resiliente",
                            style = MaterialTheme.typography.labelMedium,
                            color = brandBlue,
                        )
                    }
                }
            }
        }
    }
}

@ScreenPreview
@Composable
private fun LoginScreenPreview() {
    RcrTheme {
        LoginScreenContent(
            state = UiState(platformUser = "tecnico@example.org"),
            onPickTenant = {},
            onCancelLogin = {},
            onLogin = { _, _ -> },
            onGuest = {},
        )
    }
}
