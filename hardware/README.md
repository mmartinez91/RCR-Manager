# Hardware

Placas propias del producto. La arquitectura y las decisiones de cada placa
están en `docs/hardware/`; aquí van los ficheros de diseño.

| Carpeta | Placa | Estado |
|---|---|---|
| `placa-base-heltec/` | Placa base para el Heltec WiFi LoRa 32 V3 | Rev. A: esquema generado, sin PCB |

## Cómo se trabaja

El esquema de la rev. A sale de `placa-base-heltec/design.py`: piezas, valores,
huellas y redes como datos de Python.

```
python tools/gen_sch.py placa-base-heltec    # escribe los .kicad_sch (una hoja por bloque)
python tools/check_sch.py placa-base-heltec  # ERC de KiCad + netlist igual que design.py
python tools/bom.py placa-base-heltec        # bom/bom-<variante>.csv en formato JLCPCB
```

Las piezas se conectan con etiquetas globales: cada pin lleva su etiqueta con el
nombre de la red. Mientras el diseño cambie mucho, se edita `design.py` y se
regenera. Cuando empiece el PCB, el esquema pasa a editarse en KiCad y
`design.py` se queda como histórico. A partir de ese momento, regenerar machaca
lo hecho a mano.

Requiere KiCad 10. Si no está en la ruta por defecto, se indica con las
variables `KICAD_SHARE` (carpeta `share/kicad`) y `KICAD_CLI` (ejecutable
`kicad-cli`).

## Variantes de montaje

Un mismo PCB sirve para todas las variantes; solo cambia qué piezas se montan.
El campo `variante` de cada pieza dice dónde va:

| Variante | Lleva |
|---|---|
| `nodo` | Zócalos del Heltec, alimentación, RS-485, entradas, relé y entradas analógicas (I2C) |
| `eth` | `nodo` + W5500 y RJ-45 de red |
| `eth-poe` | `eth` + módulo PoE Ag9912LP |
| `4g` | `nodo` + fuente y conector del módem A7670E |

Las piezas con el campo `Verificar` tienen valores pendientes de cerrar antes de
encargar.
