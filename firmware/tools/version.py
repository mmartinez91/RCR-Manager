"""
Numero de version completo del firmware, antes de cada compilacion
(platformio.ini: extra_scripts = pre:tools/version.py).

    RCR_FW_VERSION = <X.Y.Z de include/firmware_version.h>.<compilacion>[-local]

- compilacion = numero de commits que tocan firmware/ en el monorepo
  (git rev-list --count HEAD -- .). Es el
  mismo en cualquier maquina para el mismo codigo y siempre sube; un contador
  local por compilacion daria numeros distintos en cada ordenador.
- "-local": hay cambios sin commitear en ficheros versionados de firmware/. Un binario asi
  no corresponde a ningun commit y no debe confundirse con uno oficial.

Escribe include/firmware_build.h (fuera de git) SOLO si cambia, para no
recompilar todo en cada build. El flasher (`flasher/`) lee ese mismo fichero
para el manifiesto, asi que la version registrada es la del binario grabado.
"""
import os
import re
import subprocess

Import("env")  # noqa: F821  (lo inyecta SCons/PlatformIO)

PROYECTO = env["PROJECT_DIR"]  # noqa: F821
CABECERA = os.path.join(PROYECTO, "include", "firmware_version.h")
GENERADO = os.path.join(PROYECTO, "include", "firmware_build.h")


def git(*args):
    try:
        return subprocess.run(["git", *args], cwd=PROYECTO, capture_output=True,
                              text=True, timeout=10, check=True).stdout.strip()
    except Exception:
        return None


with open(CABECERA, encoding="utf-8") as f:
    m = re.search(r'#define\s+RCR_FW_VERSION_BASE\s+"([^"]+)"', f.read())
base = m.group(1) if m else "0.0.0"

cuenta = git("rev-list", "--count", "HEAD", "--", ".")
commit = git("rev-parse", "--short", "HEAD") or "desconocido"
if cuenta is None:
    compilacion, sufijo = 0, "-sinbuild"   # sin git: codigo de origen desconocido
else:
    compilacion = int(cuenta)
    sucio = git("status", "--porcelain", "--untracked-files=no", "--", ".")
    sufijo = "-local" if sucio else ""

version = f"{base}.{compilacion}{sufijo}"
contenido = (
    "// GENERADO por tools/version.py en cada compilacion: no editar ni versionar.\n"
    "#pragma once\n"
    f"#define RCR_FW_BUILD   {compilacion}\n"
    f'#define RCR_FW_COMMIT  "{commit}"\n'
    f'#define RCR_FW_VERSION "{version}"\n'
)

anterior = None
if os.path.exists(GENERADO):
    with open(GENERADO, encoding="utf-8") as f:
        anterior = f.read()
if anterior != contenido:
    with open(GENERADO, "w", encoding="utf-8", newline="\n") as f:
        f.write(contenido)
print(f"[version] firmware {version} (commit {commit})")
