# Flasher de taller

Herramienta local para instalar el firmware único en nodos Heltec V3.

Es el único canal de actualización admitido: conexión física USB y puerto
serie local. El firmware no expone OTA/FUOTA por LoRa, BLE, WiFi ni HTTP.

## Arranque

Necesita el firmware y PlatformIO. Por defecto lo busca en la carpeta hermana
`../firmware` del monorepo:

```
RCR/
├── firmware/
├── flasher/    (esta carpeta)
├── platform/
├── android/
├── hardware/
└── docs/
```

```powershell
npm install
npm start
```

Con el firmware en otra ruta: `$env:FIRMWARE_DIR = 'C:\ruta\firmware'; npm start`.

La interfaz queda en `http://127.0.0.1:3001`. Es un proceso aparte de la
plataforma porque necesita el puerto serie del ordenador y ejecuta
PlatformIO.

Al terminar correctamente, el flasher calcula el SHA-256 del `firmware.bin`
instalado y guarda un manifiesto local en `generated/manifests/` con versión,
commit, fecha, puerto y tamaño. Ese directorio está excluido de Git porque es
un registro operativo del taller.

Sólo compila y flashea el entorno `fabrica`. No genera cabeceras, no mantiene
plantillas y no maneja secretos. El nodo arranca sin inicializar; la app le
asigna después el rol, el ID, la red y la provisión, todos almacenados en NVS.
