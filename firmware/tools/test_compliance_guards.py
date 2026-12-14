#!/usr/bin/env python3
"""Regresiones de los controles regulatorios que deben fallar cerrado."""

from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]


def read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def macro_float(text: str, name: str) -> float:
    match = re.search(rf"^#define\s+{name}\s+([0-9.]+)f?", text, re.MULTILINE)
    assert match, f"falta {name}"
    return float(match.group(1))


config = read("include/config.h")
version = read("include/firmware_version.h")
uplink = read("src/uplink.cpp")
mesh = read("src/mesh_node.cpp")
airtime = read("src/duty_cycle.cpp")
config_http = read("src/config_http.cpp")
config_link = read("src/config_link.cpp")
platformio = read("platformio.ini")

bw = macro_float(config, "LORA_BW_KHZ")
freq = macro_float(config, "LORA_FREQ_MHZ")
assert freq - bw / 2000.0 >= 869.400, "el borde inferior sale de la subbanda"
assert freq + bw / 2000.0 <= 869.650, "el borde superior sale de la subbanda"
assert macro_float(config, "DUTY_CYCLE_PERCENT") <= 10.0, "duty legal superior al 10 %"
assert macro_float(config, "DUTY_ROUTINE_PERCENT") < macro_float(config, "DUTY_CYCLE_PERCENT"), (
    "no hay reserva de aire para emergencias"
)

assert '#define RCR_FW_OTA_ENABLED    0' in version, "OTA debe permanecer deshabilitada"
for relative in ("src", "include"):
    for file in (ROOT / relative).glob("**/*"):
        if not file.is_file() or file.suffix not in {".h", ".cpp"}:
            continue
        text = file.read_text(encoding="utf-8")
        assert "setInsecure(" not in text, f"TLS inseguro en {file.relative_to(ROOT)}"
        assert "ArduinoOTA" not in text, f"OTA reintroducida en {file.relative_to(ROOT)}"
        assert "Update.h" not in text, f"escritura OTA reintroducida en {file.relative_to(ROOT)}"

assert "setCACert(Settings.httpCaPem())" in uplink, "HTTPS no fija una CA"
assert 'strncmp(url, "https://", 8)' in uplink, "uplink no exige HTTPS"
assert "PubSubClient" not in uplink and "PubSubClient" not in platformio, "MQTT inseguro compilado"
assert 'strncmp(s, "https://", 8)' in config_link, "provision permite uplink sin HTTPS"
assert 'server.on("/ota"' not in config_http, "endpoint OTA expuesto"
assert "_duty.countOverride" not in mesh, "se permite superar el duty cycle"
assert "flags |= ALARM_FLAG_DUTY_OVERRIDE" not in mesh, "alarma marcada fuera de norma"
assert ">= 0.016" in airtime, "airtime no activa LDRO para simbolos largos"

print("OK: radio, duty cycle, TLS y actualizacion local protegidos")
