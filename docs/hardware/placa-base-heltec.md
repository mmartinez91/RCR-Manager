# Placa base para Heltec WiFi LoRa 32 V3 — arquitectura (rev. A, borrador)

Estado: **esquema rev. A dibujado** (repositorio de hardware,
`placa-base-heltec/`, commit `6de06b1`); falta el PCB. Nada está fabricado ni
probado. Los componentes son candidatos: el stock y el precio en JLCPCB se
fijan antes de encargar.

## 1. Objetivo

Una placa base donde el Heltec V3 se enchufa por sus dos peines (sin soldar ni
cablear), que lleva todo lo que hoy se monta con módulos sueltos y cables, y
que se fabrica **montada por el fabricante (PCBA, JLCPCB)** para escalar.
Va dentro de una **caja estanca IP65**.

Lleva:

| Bloque | Para qué |
|---|---|
| Zócalos del Heltec | Enchufar y cambiar el Heltec sin herramientas |
| Fuente de alimentación | 12/24 V del cuadro o de la batería solar general; placa solar individual; PoE |
| RS-485 integrado | Sensores Modbus y cámaras, en bornas y en RJ-45 |
| 4 entradas digitales | Contacto seco o tensión: salidas de relé de cámara, puertas, pulsos |
| Ethernet + PoE | Salida a internet por cable del router, y alimentarlo desde un switch PoE |
| Conector de módem 4G | Futuro módem SIMCom por UART, con su propia alimentación |

La **batería individual** es una LiPo plana al conector SH1.25 del propio
Heltec: la carga su circuito, y la placa base solo le da 5 V por el pin `5V`
(datasheet V3 §3.2: con el pin 5V alimentado se puede conectar la LiPo y se
carga).

## 2. Heltec V3: mecánica y pines

Del datasheet oficial (HTIT-WB32LA V3.2, Rev 1.1):

- Placa 50,2 × 25,5 × 10,2 mm. Dos peines de 18 pines a 2,54 mm.
- **Separación entre peines: 22,86 mm** (0,9"). Medido sobre el dibujo
  acotado; confirmar con calibre sobre una placa real antes de enviar.
- Pin 1 de J2 y de J3 en el extremo del USB-C. Vista superior (pantalla
  arriba, USB abajo): J3 a la izquierda, J2 a la derecha.
- La antena WiFi/BLE (muelle) está en el extremo contrario al USB: **zona sin
  cobre en la placa base debajo de ese extremo**. La antena LoRa sale por el
  U.FL a un pasamuros SMA de la caja.

| J2 | Señal | J3 | Señal |
|---|---|---|---|
| 1 | GND | 1 | GND |
| 2 | **5V** (entrada 4,7–6 V) | 2 | 3V3 (sale ≤500 mA) |
| 3 | Ve (3,3 V conmutado, ≤350 mA) | 3 | 3V3 |
| 4 | Ve | 4 | GPIO37 — ADC_Ctrl (ocupado) |
| 5 | GPIO44 U0RXD (USB-serie) | 5 | GPIO46 (pin de arranque) |
| 6 | GPIO43 U0TXD (USB-serie) | 6 | GPIO45 (pin de arranque) |
| 7 | RST | 7 | GPIO42 |
| 8 | GPIO0 — botón PRG | 8 | GPIO41 |
| 9 | GPIO36 — Vext_Ctrl (ocupado) | 9 | GPIO40 |
| 10 | GPIO35 — LED (ocupado) | 10 | GPIO39 |
| 11 | GPIO34 | 11 | GPIO38 |
| 12 | GPIO33 | 12 | GPIO1 — VBAT (ocupado) |
| 13 | GPIO47 | 13 | GPIO2 |
| 14 | GPIO48 | 14 | GPIO3 |
| 15 | GPIO26 | 15 | GPIO4 |
| 16 | GPIO21 — OLED RST (ocupado) | 16 | GPIO5 |
| 17 | GPIO20 | 17 | GPIO6 |
| 18 | GPIO19 | 18 | GPIO7 |

## 3. Asignación de GPIO en la placa base

Respeta lo que ya usa el firmware (`firmware/include/config.h`): entradas en
2–5 y RS-485 en 6/7/42.

| GPIO | Uso | Notas |
|---|---|---|
| 2, 3, 4, 5 | Entradas digitales IN1–IN4 | Activas a nivel bajo, como hoy |
| 6 | RS-485 TX (DI) | Firmware actual |
| 7 | RS-485 RX (RO) | Firmware actual |
| 42 | RS-485 DE/RE | Firmware actual |
| 47 | W5500 SCK | SPI propio (el SPI de la radio es otro) |
| 48 | W5500 MOSI | |
| 33 | W5500 MISO | |
| 34 | W5500 CS | |
| 38 | W5500 INT | |
| 39 | W5500 RST | |
| 40 | TX del ESP32 → RXD del módem | UART2 en el firmware (la UART1 es del RS-485); por el traductor de niveles |
| 41 | RX del ESP32 ← TXD del módem | Ídem |
| 26 | Módem PWRKEY | Por transistor |
| 19 | **I2C SDA** de la placa base | No va al USB: R3 sin montar en el Heltec |
| 20 | **I2C SCL** de la placa base | Ídem, R29 sin montar. Pull-ups de 4,7k en la placa (R200, R201): el firmware no activa las internas |
| 45, 46 | **Sin usar** | Pines de arranque: no se cargan |
| 43, 44 | Sin usar | Son el USB-serie de programación |

Quedan libres: ninguno útil. Lo que no cabe en GPIO va por el bus I2C de la
placa base (§6 bis). El I2C de la OLED (GPIO17/18) no sale a los peines del
Heltec, por eso hace falta un bus propio.

Dispositivos en el bus I2C de GPIO19/20:

| Dirección | Pieza | Uso |
|---|---|---|
| 0x20 | TCA9554 (expansor de 8 bits) | P0 relé · P1 encendido de la fuente del módem · P2 estado (STATUS) del módem · P3–P7 libres |
| 0x48 | ADS1115 (ADC de 16 bits, 4 canales) | AIN0 4–20 mA · AIN1 entrada 12/24 V · AIN2 entrada solar · AIN3 tensión externa 0–30 V |

## 4. Alimentación

```
 12/24 V (cuadro o batería solar general) ──[fusible PTC]─[TVS 36 V]─[anti-inversión]─┐
 Placa solar 6–24 V ───────────────────────[TVS]──────────[diodo]────────────────────┤ VIN (6–36 V)
 PoE 802.3af (RJ-45 de red) ──[módulo PD → 12 V, opcional]──[diodo]──────────────────┘
                                                                                     │
                     ┌───────────────────────────────────────────────────────────────┤
                     │                                                               │
              Buck 5,3 V / 2 A                                            Buck 4,0 V / 3 A (solo 4G)
                     │                                                    habilitado por I2C   
     5V_BUCK ────────┼──[SS34]─→ pin 5V del Heltec (~4,9 V, carga la LiPo)         │
                     │                                                        Módem 4G
                LDO 3,3 V (solo Ethernet)
                     │
                   W5500

 3V3 del Heltec ─→ RS-485 (o Ve, por puente) · pull-ups de las entradas · lado 3,3 V del módem
```

- **VIN de 6 a 36 V** cubre 12 V y 24 V (con picos de carga hasta ~29 V) y
  paneles de 6 V y de 12 V nominales. El buck tiene que funcionar con poca
  diferencia entrada-salida (panel de 6 V a pleno sol da ~6,5 V): candidato
  de tipo síncrono con ciclo de trabajo alto y entrada hasta 42 V o más (TI
  LMR33630/LMR36015 o equivalente con stock en JLC).
- Las entradas se combinan con diodos Schottky (o controladores de diodo
  ideal si la caída importa en solar). Sin MPPT: la carga de la LiPo la hace el
  Heltec desde los 5 V; para paneles grandes y batería de plomo se usa el
  regulador solar externo de la "batería general" y entra por 12/24 V.
- Buck **TPS54360** (60 V, 3,5 A) para los dos: margen sobre el pico que deja
  pasar el TVS de 33 V. Arranca a ~5,6 V y para a ~5,0 V (divisor en EN). La
  compensación y las bobinas son valores de partida: **validar con WEBENCH**.
- El buck da 5,3 V y un Schottky los baja a ~4,9 V en el pin 5V. Así el USB-C
  del Heltec no alimenta la placa base hacia atrás cuando se programa con la
  placa enchufada.
- **Cambio respecto al borrador:** el LDO de 3,3 V solo alimenta el W5500. El
  RS-485 y las entradas van al 3V3 del Heltec, que existe también cuando el
  nodo vive solo de la LiPo (sin VIN no hay 5 V en la placa base). El RS-485
  puede pasar al `Ve` conmutado con un puente de soldadura (JP1), para que el
  firmware lo apague en reposo.
- La **fuente del módem** va aparte (picos de ~2 A) y solo se monta en placas
  con módem.

## 5. RS-485

- Transceptor 3,3 V con DE/RE (MAX3485/SP3485/THVD1450, el que tenga stock).
- Protección: TVS bidireccional para RS-485 (SM712). En el esquema rev. A no
  van PTC en A y B; se añaden si el banco muestra que hacen falta.
- Terminación de 120 Ω y resistencias de polarización por **puentes**, para
  ponerlas solo en los extremos del bus.
- Dos conectores en paralelo:
  - Borna enchufable de 3 polos: A, B, GND.
  - **RJ-45 de bus** con el pinout Modbus sobre RJ-45: 4 = D1 (B), 5 = D0 (A),
    8 = común. Este RJ-45 **no es de red**: va rotulado "RS-485".

## 6. Entradas digitales (4)

- **Optoacopladas** (decidido, PC817C): aceptan 5–30 V con 4,7 kΩ en serie
  y un diodo en antiparalelo contra la inversión. Para contacto seco la placa
  da una salida "V+" de mojado en la misma borna: desde VIN por PTC o, en
  nodos solo con LiPo, desde el 3V3 del Heltec (puente JP5).
- El común (COM) se une a GND con un puente (JP6) para usar V+; abierto, la
  entrada queda aislada para tensión externa.
- La salida del opto tira del GPIO a GND: activa a nivel bajo, compatible con
  `CAMERA_ACTIVE_LOW` del firmware actual.
- Filtro RC para rebotes y ruido de cable largo.

## 6 bis. Relé y entradas analógicas (I2C)

Lo piden las plantillas de `docs/datos-genericos.md` §6: agricultura
(relé, pluviómetro por pulsos y 4–20 mA) y cámara autónoma (alarma, batería y
panel). En el ESP32-S3 solo vale el ADC1 (GPIO1–10), y en el Heltec esos pines
son las entradas 2–5. Por eso van por I2C. Se montan en todas las variantes,
porque un único BOM base abarata la tirada.

- **Relé** SPDT de 5 V (Omron G5LE) en una borna NA/COM/NC. Se acciona desde
  P0 del TCA9554 con un 2N7002. La bobina sale de los 5 V del buck, así que
  **no funciona con la LiPo sola**. Solo para baja tensión: válvulas o bombas
  de 12/24 V.
- **4–20 mA:** shunt de 150 Ω al 0,1 % (20 mA dan 3,0 V). La borna da V_LOOP
  (VIN por PTC) para transmisores a dos hilos.
- **Batería y panel:** divisores 100k/10k sobre las propias entradas de 12/24 V
  y solar, sin cables extra (36 V dan 3,27 V).
- **Tensión externa** de 0–30 V en la borna, con el mismo divisor.
- Los canales que llegan desde fuera (4–20 mA y 0–30 V) llevan un filtro RC y
  diodos que los limitan a GND y 3,3 V.
- **Pulsos** (pluviómetro): por una de las entradas optoacopladas 2–5. El
  PC817 y el filtro de 100 nF limitan la frecuencia, pero un pluviómetro va
  sobrado.

## 7. Ethernet y PoE

- **W5500** (controlador Ethernet con TCP/IP por SPI): el ESP32-S3 no tiene
  MAC Ethernet propio.
- RJ-45 con magnéticos integrados y salida PoE: Abracon ARJP11A (está en las
  librerías de KiCad). **Pendiente:** confirmar con su hoja de datos que V+/V−
  cubren los dos modos PoE (pares de datos y pares libres) y el patillaje de
  los LED. La web de Abracon bloqueó la descarga.
- PoE: **módulo opcional** (decidido), Silvertel Ag9912LP (12 V) que entra a
  VIN. Solo en placas de router alimentadas por switch PoE.
- Uso principal: **salida a internet del router por cable**.

## 8. Módem 4G

Módulo decidido: **SIMCom A7670E** (LTE Cat-1). Del manual de hardware de la
serie A7670:

- Alimentación (VBAT) de 3,4 a 4,2 V, con 3,8 V recomendados, y picos de 2,8 A.
- UART a 1,8 V.
- PWRKEY y RESET activos a nivel bajo, con pull-up interno a VBAT.

En la rev. A el módem va en **una placa aparte, unida por un cable a un
conector propio**, en lugar de soldar el módulo en la placa base:

- El A7670E-LASE no aparecía en stock en LCSC: JLC no lo montaría sin pedirlo
  aparte.
- Su huella LGA de 88 pads no está en KiCad y habría que dibujarla del plano de
  SIMCom. Un error ahí estropea la tirada.
- El firmware PPP todavía no existe.

Cuando el 4G funcione con la rev. A, la rev. B puede llevar el módulo soldado.

Conector J9, de 2×5 a 2,54 mm y con llave:

| Pin | Señal | Pin | Señal |
|---|---|---|---|
| 1 | VMOD (4,0 V) | 2 | VMOD |
| 3 | GND | 4 | GND |
| 5 | MOD_TXD (sale del módem) | 6 | MOD_RXD (entra al módem) |
| 7 | PWRKEY (drenador abierto) | 8 | STATUS |
| 9 | VIO (referencia lógica del módem) | 10 | RESET (reservado, sin conectar) |

- El traductor de niveles TXS0104E adapta TXD, RXD y STATUS entre el VIO del
  módem (1,8 V en un módulo sin adaptación) y los 3,3 V del Heltec. Si la placa
  del módem ya trabaja a 3,3 V y no da VIO, se cierra JP7.
- PWRKEY se acciona con un 2N7002 desde GPIO26.
- La fuente es de 4,0 V / 3 A, se habilita desde el expansor I2C (P1) y queda apagada en el
  reset. Lleva 470 µF + 100 µF junto al conector para los picos.
- El firmware de PPP es línea de trabajo aparte (exige migrar al core 3.x).

## 9. Conectores y mecánica

- Todo lo de campo en **un solo borde**, hacia los prensaestopas de la caja:
  VIN, solar, RS-485 (borna), entradas (IN1–IN4 + V+ + GND).
- RJ-45 de red y RJ-45 de bus en el mismo borde (o en el contiguo).
- USB-C del Heltec accesible desde un borde, para programar sin desmontar.
- 4 taladros M3. Tamaño objetivo **~100 × 70 mm** para cajas IP65 comerciales
  de 120 × 80 mm o 115 × 90 mm. Se ajusta al elegir la caja.
- Zócalos hembra 1×18 de 2,54 mm (perfil bajo) para el Heltec, más un
  separador o tornillo en el extremo de la antena para que no vibre.

## 10. Fabricación

- PCBA en JLCPCB, componentes SMD de la librería básica/extendida siempre
  que se pueda (las piezas "básicas" no pagan cargo de montaje por referencia).
- **4 capas**: el W5500 y los buck van mejor con plano de masa continuo; en
  JLC la diferencia de precio con 2 capas ya es pequeña.
- Conectores de agujero pasante (bornas, RJ-45, zócalos): montaje THT del
  propio JLC o soldadura en taller, según precio por tirada.
- Variantes por montaje (mismo PCB, distinto BOM):
  - **Nodo**: sin W5500 ni PoE ni módem.
  - **Router Ethernet**: con W5500 (+ PoE opcional).
  - **Router 4G**: con fuente y conector de módem.

## 11. Impacto en el firmware

- Ethernet (W5500) como enlace de subida: elegir el enlace por orden
  **Ethernet → WiFi → 4G**, comprobando que hay internet de verdad (no solo
  enlace físico).
- Desplazar nada de lo actual: entradas y RS-485 siguen en los mismos pines.
- Apagar RS-485 por `Ve` en nodos de batería.
- Coordinar con la sesión de firmware antes de tocar `firmware/`.

## 12. Decisiones

Tomadas el 2026-10-24:

| Tema | Decisión |
|---|---|
| Entradas | Optoacopladas |
| PoE | Módulo opcional (Ag9912LP) |
| Módem | SIMCom A7670E; en la rev. A, en placa aparte con conector (§8) |
| Primera tirada | 5 prototipos |
| Caja IP65 | Sin decidir: el PCB se dibuja a ~100 × 70 mm y se ajusta al elegirla |

Pendiente antes de encargar:

1. Medir con calibre la separación de los peines del Heltec (22,86 mm).
2. Compensación y bobinas de los dos TPS54360, con WEBENCH.
3. Hoja de datos del ARJP11A: modos PoE y patillaje de los LED (§7).
4. Terminaciones del W5500 contra el diseño de referencia de WIZnet, y la
   carga del cristal.
5. Códigos LCSC y stock de cada pieza. La BOM ya está por variante en el
   repositorio de hardware, pero aún sin códigos.
6. Placa A7670E concreta y su cable al conector J9.
