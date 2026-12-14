param([string]$Serial = 'emulator-5554')
$ErrorActionPreference = 'Stop'
$adbPath = if ($env:ADB) { $env:ADB } else { Join-Path $env:LOCALAPPDATA 'Android/Sdk/platform-tools/adb.exe' }
$reportDir = Join-Path $PSScriptRoot '../app/build/reports/settings-navigation'
New-Item -ItemType Directory -Force $reportDir | Out-Null
function Invoke-Adb { & $adbPath -s $Serial @args; if($LASTEXITCODE -ne 0){throw "ADB failed: $args"} }
function Read-Ui {
    for($attempt=0; $attempt -lt 8; $attempt++) {
        $dump = (Invoke-Adb shell uiautomator dump /sdcard/settings-check.xml) -join "`n"
        if($dump -match 'dumped to:') {
            [xml]$doc = (Invoke-Adb shell cat /sdcard/settings-check.xml) -join "`n"
            return ,$doc
        }
        Start-Sleep -Milliseconds 500
    }
    throw 'Emulator UI did not become ready'
}
function Tap-Node($node) {
    $numbers = [regex]::Matches($node.bounds, '\d+') | ForEach-Object { [int]$_.Value }
    Invoke-Adb shell input tap ([int](($numbers[0]+$numbers[2])/2)) ([int](($numbers[1]+$numbers[3])/2)) | Out-Null
}
function Find-Text([string]$label, [int]$scrolls = 0) {
    for($i=0; $i -le $scrolls; $i++) {
        $doc = Read-Ui
        $node = @($doc.SelectNodes('//node')) | Where-Object { $_.text -eq $label } | Select-Object -First 1
        if($node){ return $node }
        if($i -lt $scrolls){ Invoke-Adb shell input swipe 540 1950 540 700 300 | Out-Null }
    }
    throw "Missing control: $label"
}
$doc = Read-Ui
$guest = @($doc.SelectNodes('//node')) | Where-Object { $_.text -eq 'Continuar como invitado' } | Select-Object -First 1
if($guest){ Tap-Node $guest }
Tap-Node (Find-Text 'Ajustes')
$null = Find-Text 'LoRaWAN' 0
$checks = [ordered]@{
    'Resumen' = 'Pendiente de subir'
    'Redes' = 'Configuración de redes'
    'Nodos' = 'Configuración de nodos'
    'LoRaWAN' = 'Iniciar sesión'
    'Conectividad local' = 'Bluetooth y Wi-Fi'
    'Cuenta RCR' = 'Cuenta'
    'Sincronización' = 'Pendiente de subir'
    'Inventario/VaultKey' = 'VaultKey'
    'Gestor Alarmas' = 'Iniciar sesión'
    'Sistema' = 'Ajustes de Android para RCR.'
    'Usuarios' = 'Iniciar sesión'
    'Información del sistema' = 'Versión de la app'
}
Invoke-Adb shell screencap -p /sdcard/settings-menu.png | Out-Null
Invoke-Adb pull /sdcard/settings-menu.png (Join-Path $reportDir 'menu.png') | Out-Null
foreach($label in $checks.Keys) {
    Tap-Node (Find-Text $label 5)
    $null = Find-Text $checks[$label] 3
    $doc = Read-Ui
    if($label -in @('LoRaWAN','Usuarios','Gestor Alarmas')) {
        $writes = @($doc.SelectNodes('//node')) | Where-Object { $_.text -in @('Crear red','Añadir usuario','Crear regla','Crear canal') }
        if($writes){throw "Guest sees administrative actions: $label"}
    }
    Write-Output "PASS: $label"
    Invoke-Adb shell input keyevent 4 | Out-Null
    $null = Find-Text 'Resumen' 0
}
Invoke-Adb shell input swipe 540 1950 540 700 300 | Out-Null
$null = Find-Text 'Información del sistema' 3
Invoke-Adb shell screencap -p /sdcard/settings-menu-bottom.png | Out-Null
Invoke-Adb pull /sdcard/settings-menu-bottom.png (Join-Path $reportDir 'menu-bottom.png') | Out-Null
'12 destinations and guest access checks passed.' | Set-Content (Join-Path $reportDir 'result.txt')
