"""Placa base para Heltec WiFi LoRa 32 V3, rev. A: piezas, valores, huellas y redes.

Es la fuente del esquema: tools/gen_sch.py la convierte en placa-base-heltec.kicad_sch.
Arquitectura y decisiones: docs/hardware/placa-base-heltec.md.

Cada pieza: (ref, simbolo, valor, huella, {pin: red}, extra). Los pines sin red
quedan marcados como no conectados. "variante" dice en que montajes va la
pieza: base (todas), eth, poe, 4g. "verificar" marca valores que hay que
cerrar antes de encargar (calculo o datasheet pendiente).
"""

TITLE = 'Placa base Heltec V3'
REV = 'A'
COMPANY = 'RCR'

R0603 = 'Resistor_SMD:R_0603_1608Metric'
R1206 = 'Resistor_SMD:R_1206_3216Metric'
C0603 = 'Capacitor_SMD:C_0603_1608Metric'
C1206 = 'Capacitor_SMD:C_1206_3216Metric'
C1210 = 'Capacitor_SMD:C_1210_3225Metric'
CP8 = 'Capacitor_SMD:CP_Elec_8x10'
CP10 = 'Capacitor_SMD:CP_Elec_10x10'
LED0603 = 'LED_SMD:LED_0603_1608Metric'
HDR2 = 'Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical'
SJ3 = 'Jumper:SolderJumper-3_P1.3mm_Bridged12_RoundedPad1.0x1.5mm'
SJ2 = 'Jumper:SolderJumper-2_P1.3mm_Open_RoundedPad1.0x1.5mm'
TP = 'TestPoint:TestPoint_Pad_D1.5mm'


def tb(n):
    return 'TerminalBlock_Phoenix:TerminalBlock_Phoenix_MKDS-1,5-%d-5.08_1x%02d_P5.08mm_Horizontal' % (n, n)


PARTS = []
BLOCKS = []


def block(name):
    BLOCKS.append((name, []))


def part(ref, sym, value, fp, nets, **extra):
    extra.setdefault('variante', 'base')
    PARTS.append((ref, sym, value, fp, nets, extra))
    BLOCKS[-1][1].append(ref)


def R(ref, value, a, b, fp=R0603, **kw):
    part(ref, 'Device:R', value, fp, {'1': a, '2': b}, **kw)


def C(ref, value, a, b, fp=C0603, **kw):
    part(ref, 'Device:C', value, fp, {'1': a, '2': b}, **kw)


def CP(ref, value, pos, neg, fp=CP8, **kw):
    part(ref, 'Device:C_Polarized', value, fp, {'1': pos, '2': neg}, **kw)


def LED(ref, value, anode, cathode, **kw):
    part(ref, 'Device:LED', value, LED0603, {'1': cathode, '2': anode}, **kw)


# ---------------------------------------------------------------- Heltec
block('Heltec WiFi LoRa 32 V3 (zocalos)')
# J2 del Heltec (derecha en vista superior). Pin 1 en el extremo del USB-C.
part('J1', 'Connector:Conn_01x18_Socket', 'Heltec J2',
     'Connector_PinSocket_2.54mm:PinSocket_1x18_P2.54mm_Vertical', {
         '1': 'GND', '2': '+5V_HELTEC', '3': 'VE', '4': 'VE',
         # 5-10: U0RXD, U0TXD, RST, GPIO0, GPIO36, GPIO35: ocupados en el Heltec
         '11': 'ETH_CS', '12': 'ETH_MISO', '13': 'ETH_SCK', '14': 'ETH_MOSI',
         # 17-18: GPIO20/19, bus I2C propio (el de la OLED, 17/18, no sale a los peines)
         '15': 'MOD_PWRKEY_CTL', '17': 'I2C_SCL', '18': 'I2C_SDA',
     })
# J3 del Heltec (izquierda en vista superior).
part('J2', 'Connector:Conn_01x18_Socket', 'Heltec J3',
     'Connector_PinSocket_2.54mm:PinSocket_1x18_P2.54mm_Vertical', {
         '1': 'GND', '2': '3V3', '3': '3V3',
         # 4-6: GPIO37 (ADC_Ctrl), GPIO46 y GPIO45 (arranque): sin usar
         '7': 'RS485_DE', '8': 'MOD_RX_3V3', '9': 'MOD_TX_3V3',
         '10': 'ETH_RST', '11': 'ETH_INT',
         # 12: GPIO1 (VBAT del Heltec)
         '13': 'IN1_GPIO', '14': 'IN2_GPIO', '15': 'IN3_GPIO', '16': 'IN4_GPIO',
         '17': 'RS485_TX', '18': 'RS485_RX',
     })
part('#FLG1', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': '3V3'})
part('#FLG2', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': 'VE'})

# ---------------------------------------------------------------- Entradas de alimentacion
block('Entradas de alimentacion: 12/24 V, solar, PoE -> VIN 6-36 V')
part('J3', 'Connector:Screw_Terminal_01x02', '12/24 V', tb(2), {'1': 'VDC_IN', '2': 'GND'})
part('F1', 'Device:Polyfuse', 'PTC 1.5A 33V', 'Fuse:Fuse_1812_4532Metric', {'1': 'VDC_IN', '2': 'VDC_F'})
part('D1', 'Device:D_TVS', 'SMBJ33CA', 'Diode_SMD:D_SMB', {'1': 'VDC_F', '2': 'GND'})
part('D2', 'Device:D_Schottky', 'SS310', 'Diode_SMD:D_SMA', {'1': 'VIN', '2': 'VDC_F'})
part('J4', 'Connector:Screw_Terminal_01x02', 'Solar 6/12 V', tb(2), {'1': 'VSOL_IN', '2': 'GND'})
part('F2', 'Device:Polyfuse', 'PTC 1.5A 33V', 'Fuse:Fuse_1812_4532Metric', {'1': 'VSOL_IN', '2': 'VSOL_F'})
part('D3', 'Device:D_TVS', 'SMBJ33CA', 'Diode_SMD:D_SMB', {'1': 'VSOL_F', '2': 'GND'})
part('D4', 'Device:D_Schottky', 'SS310', 'Diode_SMD:D_SMA', {'1': 'VIN', '2': 'VSOL_F'})
# PoE: Ag9912LP (salida 12 V); mismo patillaje que el Ag9905LP del simbolo.
part('U1', 'Converter_DCDC_Isolated:Ag9905LP', 'Ag9912LP',
     'Converter_DCDC:Converter_DCDC_Silvertel_Ag99xxLP_THT', {
         '1': 'POE_12V', '2': 'POE_12V', '3': 'GND',
         '5': 'POE_VP', '6': 'POE_VP', '7': 'POE_VN', '8': 'POE_VN',
     }, variante='poe')
part('D5', 'Device:D_Schottky', 'SS310', 'Diode_SMD:D_SMA', {'1': 'VIN', '2': 'POE_12V'}, variante='poe')
CP('C1', '100uF 50V', 'VIN', 'GND', fp=CP10)
part('#FLG3', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': 'VIN'})


# ---------------------------------------------------------------- Bucks
def buck(n, u, vout_net, en_nets, l_value, rtop, rbot, variante, note):
    """TPS54360 (60 V, 3,5 A, no sincrono) segun la hoja de datos de TI.
    Compensacion y bobina: valores de partida, verificar con WEBENCH."""
    sw, boot, fb, comp, rt, en = ('%s_%s' % (x, u) for x in ('SW', 'BOOT', 'FB', 'COMP', 'RT', 'EN'))
    part(u, 'Regulator_Switching:TPS54360DDA', 'TPS54360DDA', 'Package_SO:TI_SO-PowerPAD-8_ThermalVias', {
        '1': boot, '2': 'VIN', '3': en, '4': rt, '5': fb, '6': comp, '7': 'GND', '8': sw, '9': 'GND',
    }, variante=variante, nota=note)
    C('C%d' % n, '4.7uF 50V', 'VIN', 'GND', fp=C1206, variante=variante)
    C('C%d' % (n + 1), '4.7uF 50V', 'VIN', 'GND', fp=C1206, variante=variante)
    C('C%d' % (n + 2), '100nF 50V', 'VIN', 'GND', variante=variante)
    C('C%d' % (n + 3), '100nF', boot, sw, variante=variante)
    part('L%d' % n, 'Device:L', l_value, 'Inductor_SMD:L_Bourns_SRR1260', {'1': sw, '2': vout_net},
         variante=variante, verificar='Isat >= 5 A')
    part('D%d' % n, 'Device:D_Schottky', 'B560C', 'Diode_SMD:D_SMC', {'1': sw, '2': 'GND'}, variante=variante)
    C('C%d' % (n + 4), '22uF 25V', vout_net, 'GND', fp=C1206, variante=variante)
    C('C%d' % (n + 5), '22uF 25V', vout_net, 'GND', fp=C1206, variante=variante)
    R('R%d' % n, rtop, vout_net, fb, variante=variante)
    R('R%d' % (n + 1), rbot, fb, 'GND', variante=variante)
    R('R%d' % (n + 2), '162k', rt, 'GND', variante=variante, nota='fsw ~600 kHz')
    R('R%d' % (n + 3), '16.9k', comp, 'COMPC_' + u, variante=variante, verificar='compensacion')
    C('C%d' % (n + 6), '6.8nF', 'COMPC_' + u, 'GND', variante=variante, verificar='compensacion')
    C('C%d' % (n + 7), '47pF', comp, 'GND', variante=variante, verificar='compensacion')
    en_top, en_bot = en_nets
    R('R%d' % (n + 4), en_top[0], en_top[1], en, variante=variante)
    R('R%d' % (n + 5), en_bot, en, 'GND', variante=variante)


block('Buck 5,3 V / 2 A -> pin 5V del Heltec (carga la LiPo) y 3,3 V de Ethernet')
# UVLO por divisor en EN: arranca a ~5,6 V y para a ~5,0 V.
buck(10, 'U2', '5V_BUCK', (('133k', 'VIN'), '35.7k'), '15uH', '56.2k', '10k', 'base',
     'Vout = 0,8 V x (1 + 56,2k/10k) = 5,30 V')
# El diodo baja a ~4,9 V (rango del pin 5V: 4,7-6 V) e impide que el USB-C del
# Heltec alimente la placa base hacia atras.
part('D6', 'Diode:SS34', 'SS34', 'Diode_SMD:D_SMA', {'1': '+5V_HELTEC', '2': '5V_BUCK'})
part('#FLG7', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': '5V_BUCK'})
part('#FLG8', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': '+5V_HELTEC'})
R('R30', '2.2k', '5V_BUCK', 'LED_PWR_A')
LED('D7', 'Verde', 'LED_PWR_A', 'GND')
part('U3', 'Regulator_Linear:AMS1117-3.3', 'AMS1117-3.3', 'Package_TO_SOT_SMD:SOT-223-3_TabPin2', {
    '1': 'GND', '2': '3V3_ETH', '3': '5V_BUCK'}, variante='eth')
C('C30', '10uF', '5V_BUCK', 'GND', fp=C1206, variante='eth')
C('C31', '22uF', '3V3_ETH', 'GND', fp=C1206, variante='eth')

block('Buck 4,0 V / 3 A para el modem 4G (habilitado por el expansor I2C)')
# EN desde P1 del TCA9554 (umbral 1,2 V). El expansor arranca con sus pines en
# entrada, asi que el pull-down deja el modem apagado hasta que el firmware lo enciende.
buck(40, 'U4', 'VMOD', (('1k', 'MOD_EN'), '100k'), '10uH', '40.2k', '10k', '4g',
     'Vout = 0,8 V x (1 + 40,2k/10k) = 4,02 V')
CP('C50', '470uF 10V', 'VMOD', 'GND', variante='4g', nota='reserva para picos de 2,8 A del A7670E')
C('C51', '100uF 10V', 'VMOD', 'GND', fp=C1210, variante='4g')

# ---------------------------------------------------------------- RS-485
block('RS-485 (Modbus): borna y RJ-45 de bus')
# Alimentacion del transceptor: 3V3 del Heltec (por defecto) o Ve conmutado,
# que el firmware apaga en reposo en los nodos de bateria.
part('JP1', 'Jumper:SolderJumper_3_Bridged12', '3V3 / Ve', SJ3, {'1': '3V3', '2': '3V3_485', '3': 'VE'})
part('#FLG9', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': '3V3_485'})
part('U5', 'Interface_UART:MAX3485', 'SP3485EN', 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm', {
    '1': 'RS485_RX', '2': 'RS485_DE', '3': 'RS485_DE', '4': 'RS485_TX',
    '5': 'GND', '6': 'RS485_A', '7': 'RS485_B', '8': '3V3_485'})
C('C60', '100nF', '3V3_485', 'GND')
R('R60', '10k', '3V3_485', 'RS485_RX', nota='RO en alta impedancia con DE activo')
part('D60', 'Diode:SM712_SOT23', 'SM712', 'Package_TO_SOT_SMD:SOT-23', {
    '1': 'RS485_A', '2': 'RS485_B', '3': 'GND'})
R('R61', '120R', 'RS485_A', 'TERM_485', fp=R1206)
part('JP2', 'Connector:Conn_01x02_Pin', 'Terminacion', HDR2, {'1': 'TERM_485', '2': 'RS485_B'})
R('R62', '680R', '3V3_485', 'BIAS_A')
part('JP3', 'Connector:Conn_01x02_Pin', 'Polariz. A', HDR2, {'1': 'BIAS_A', '2': 'RS485_A'})
R('R63', '680R', 'BIAS_B', 'GND')
part('JP4', 'Connector:Conn_01x02_Pin', 'Polariz. B', HDR2, {'1': 'RS485_B', '2': 'BIAS_B'})
part('J5', 'Connector:Screw_Terminal_01x03', 'RS-485 A B GND', tb(3), {
    '1': 'RS485_A', '2': 'RS485_B', '3': 'GND'})
# RJ-45 de bus, pinout Modbus sobre RJ-45: 4 = D1 (B), 5 = D0 (A), 8 = comun.
part('J6', 'Connector:RJ45', 'RJ-45 RS-485', 'Connector_RJ:RJ45_Amphenol_54602-x08_Horizontal', {
    '4': 'RS485_B', '5': 'RS485_A', '8': 'GND'})

# ---------------------------------------------------------------- Entradas
block('4 entradas digitales optoacopladas (5-30 V o contacto seco)')
part('J7', 'Connector:Screw_Terminal_01x06', 'IN1-IN4 COM V+', tb(6), {
    '1': 'IN1', '2': 'IN2', '3': 'IN3', '4': 'IN4', '5': 'IN_COM', '6': 'V_WET'})
# Tension de mojado para contacto seco: VIN por PTC (defecto) o 3V3 del Heltec
# en nodos solo con LiPo.
part('F3', 'Device:Polyfuse', 'PTC 100mA 60V', 'Fuse:Fuse_1206_3216Metric', {'1': 'VIN', '2': 'VWET_VIN'})
part('JP5', 'Jumper:SolderJumper_3_Bridged12', 'VIN / 3V3', SJ3, {'1': 'VWET_VIN', '2': 'V_WET', '3': '3V3'})
# COM unido a GND para contacto seco con V+; abierto para tension externa aislada.
part('JP6', 'Connector:Conn_01x02_Pin', 'COM-GND', HDR2, {'1': 'IN_COM', '2': 'GND'})
for i in range(1, 5):
    n = 100 + i * 10
    R('R%d' % n, '4.7k', 'IN%d' % i, 'IN%d_A' % i, fp=R1206, nota='0,25 W a 30 V')
    part('U%d' % (5 + i), 'Isolator:PC817', 'PC817C', 'Package_DIP:SMDIP-4_W7.62mm', {
        '1': 'IN%d_A' % i, '2': 'IN_COM', '3': 'GND', '4': 'IN%d_GPIO' % i})
    part('D%d' % (70 + i), 'Device:D', '1N4148W', 'Diode_SMD:D_SOD-123', {
        '1': 'IN%d_A' % i, '2': 'IN_COM'}, nota='protege el LED del opto de la inversion')
    R('R%d' % (n + 1), '10k', '3V3', 'IN%d_GPIO' % i)
    C('C%d' % (70 + i), '100nF', 'IN%d_GPIO' % i, 'GND', nota='filtro de rebotes')

# ---------------------------------------------------------------- E/S por I2C
# Las plantillas (docs/datos-genericos.md §6) piden ADC y una salida de
# rele, y en el Heltec no quedan GPIO libres con ADC1. Van por un bus I2C propio
# en GPIO19 (SDA) y GPIO20 (SCL). Se montan en todas las variantes: un solo BOM
# base abarata la tirada.
block('E/S por I2C (GPIO19/20): expansor, rele y 4 entradas analogicas')
R('R200', '4.7k', '3V3', 'I2C_SDA')
R('R201', '4.7k', '3V3', 'I2C_SCL')
# TCA9554 en 0x20: P0 rele, P1 encendido del modem, P2 estado del modem.
part('U12', 'Interface_Expansion:TCA9554PW', 'TCA9554PW', 'Package_SO:TSSOP-16_4.4x5mm_P0.65mm', {
    '1': 'GND', '2': 'GND', '3': 'GND', '4': 'RELE_CTL', '5': 'MOD_EN', '6': 'MOD_STATUS_3V3',
    '8': 'GND', '14': 'I2C_SCL', '15': 'I2C_SDA', '16': '3V3'}, nota='I2C 0x20')
C('C200', '100nF', '3V3', 'GND')
# Rele SPDT de 5 V (bobina ~80 mA desde 5V_BUCK): solo funciona con VIN, no con
# la LiPo sola. Contactos para baja tension (valvulas, bombas de 12/24 V).
part('Q2', 'Transistor_FET:2N7002', '2N7002', 'Package_TO_SOT_SMD:SOT-23', {
    '1': 'RELE_G', '2': 'GND', '3': 'RELE_BOBINA'})
R('R202', '1k', 'RELE_CTL', 'RELE_G')
R('R203', '100k', 'RELE_G', 'GND')
part('D200', 'Device:D', '1N4148W', 'Diode_SMD:D_SOD-123', {'1': '5V_BUCK', '2': 'RELE_BOBINA'})
part('K1', 'Relay:G5LE-1', 'G5LE-1 DC5', 'Relay_THT:Relay_SPDT_Omron-G5LE-1', {
    '5': '5V_BUCK', '2': 'RELE_BOBINA', '1': 'RELE_COM', '3': 'RELE_NC', '4': 'RELE_NO'},
    verificar='NA/NC de los pines 3 y 4 con la hoja de Omron')
part('J10', 'Connector:Screw_Terminal_01x03', 'Rele NA COM NC', tb(3), {
    '1': 'RELE_NO', '2': 'RELE_COM', '3': 'RELE_NC'})
# ADS1115 en 0x48 (la OLED esta en otro bus):
#   AIN0 4-20 mA externo, AIN1 entrada 12/24 V (bateria), AIN2 entrada solar,
#   AIN3 tension externa 0-30 V. Divisores 100k/10k: 36 V -> 3,27 V.
part('U13', 'Analog_ADC:ADS1115IDGS', 'ADS1115IDGS', 'Package_SO:TSSOP-10_3x3mm_P0.5mm', {
    '1': 'GND', '4': 'AI_4_20', '5': 'AI_VBAT', '6': 'AI_VSOL', '7': 'AI_V3',
    '8': '3V3', '9': 'I2C_SDA', '10': 'I2C_SCL'}, nota='I2C 0x48')
C('C201', '100nF', '3V3', 'GND')
part('J11', 'Connector:Screw_Terminal_01x04', 'V_LOOP AI1 AI3 GND', tb(4), {
    '1': 'V_LOOP', '2': 'AI1_IN', '3': 'AI3_IN', '4': 'GND'})
# Alimentacion del lazo para transmisores 4-20 mA a dos hilos.
part('F4', 'Device:Polyfuse', 'PTC 100mA 60V', 'Fuse:Fuse_1206_3216Metric', {'1': 'VIN', '2': 'V_LOOP'})
R('R204', '150R 0.1%', 'AI1_IN', 'GND', fp=R1206, nota='20 mA -> 3,0 V')
R('R205', '1k', 'AI1_IN', 'AI_4_20')
C('C202', '100nF', 'AI_4_20', 'GND')
part('D201', 'Diode:BAT54S', 'BAT54S', 'Package_TO_SOT_SMD:SOT-23', {'1': 'GND', '2': '3V3', '3': 'AI_4_20'})
R('R206', '100k', 'AI3_IN', 'AI_V3')
R('R207', '10k', 'AI_V3', 'GND')
C('C203', '100nF', 'AI_V3', 'GND')
part('D202', 'Diode:BAT54S', 'BAT54S', 'Package_TO_SOT_SMD:SOT-23', {'1': 'GND', '2': '3V3', '3': 'AI_V3'})
R('R208', '100k', 'VDC_F', 'AI_VBAT')
R('R209', '10k', 'AI_VBAT', 'GND')
C('C204', '100nF', 'AI_VBAT', 'GND')
R('R210', '100k', 'VSOL_F', 'AI_VSOL')
R('R211', '10k', 'AI_VSOL', 'GND')
C('C205', '100nF', 'AI_VSOL', 'GND')

# ---------------------------------------------------------------- Ethernet
block('Ethernet W5500 + RJ-45 con magneticos y tomas PoE')
part('U10', 'Interface_Ethernet:W5500', 'W5500', 'Package_QFP:LQFP-48_7x7mm_P0.5mm', {
    '1': 'ETH_TXN', '2': 'ETH_TXP', '5': 'ETH_RXN', '6': 'ETH_RXP',
    '4': '3V3_ETH', '8': '3V3_ETH', '11': '3V3_ETH', '15': '3V3_ETH', '17': '3V3_ETH', '21': '3V3_ETH',
    '28': '3V3_ETH',
    '3': 'GND', '9': 'GND', '14': 'GND', '16': 'GND', '19': 'GND', '29': 'GND', '48': 'GND',
    '10': 'ETH_EXRES', '20': 'ETH_TOCAP', '22': 'ETH_1V2',
    '23': 'GND', '38': 'GND', '39': 'GND', '40': 'GND', '41': 'GND', '42': 'GND',
    '25': 'ETH_LINK', '27': 'ETH_ACT',
    '30': 'ETH_XI', '31': 'ETH_XO',
    '32': 'ETH_CS', '33': 'ETH_SCK', '34': 'ETH_MISO', '35': 'ETH_MOSI', '36': 'ETH_INT', '37': 'ETH_RST',
    '43': '3V3_ETH', '44': '3V3_ETH', '45': '3V3_ETH',
}, variante='eth', verificar='terminaciones segun el diseno de referencia de WIZnet')
for k, c in enumerate(['10uF', '100nF', '100nF', '100nF', '100nF', '100nF', '100nF']):
    C('C%d' % (80 + k), c, '3V3_ETH', 'GND', fp=C1206 if c == '10uF' else C0603, variante='eth')
C('C87', '4.7uF', 'ETH_TOCAP', 'GND', variante='eth')
C('C88', '10nF', 'ETH_1V2', 'GND', variante='eth')
R('R80', '12.4k 1%', 'ETH_EXRES', 'GND', variante='eth')
part('Y1', 'Device:Crystal_GND24', '25MHz', 'Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm', {
    '1': 'ETH_XI', '2': 'GND', '3': 'ETH_XO', '4': 'GND'}, variante='eth', verificar='carga 18 pF')
C('C89', '18pF', 'ETH_XI', 'GND', variante='eth')
C('C90', '18pF', 'ETH_XO', 'GND', variante='eth')
R('R81', '10k', '3V3_ETH', 'ETH_RST', variante='eth')
R('R82', '10k', '3V3_ETH', 'ETH_INT', variante='eth')
R('R83', '10k', '3V3_ETH', 'ETH_CS', variante='eth')
# Terminaciones del par TX a 3,3 V y del par RX a un nodo comun con 6,8 nF.
R('R84', '49.9R 1%', 'ETH_TXP', '3V3_ETH', variante='eth')
R('R85', '49.9R 1%', 'ETH_TXN', '3V3_ETH', variante='eth')
R('R86', '49.9R 1%', 'ETH_RXP', 'ETH_RXTERM', variante='eth')
R('R87', '49.9R 1%', 'ETH_RXN', 'ETH_RXTERM', variante='eth')
C('C91', '6.8nF', 'ETH_RXTERM', 'GND', variante='eth')
C('C92', '100nF', 'ETH_RCT', 'GND', variante='eth')
part('J8', 'Connector:RJ45_Abracon_ARJP11A-MASA-B-A-EMU2', 'ARJP11A-MASA-B-A-EMU2',
     'Connector_RJ:RJ45_Abracon_ARJP11A-MA_Horizontal', {
         '1': 'ETH_TXP', '2': 'ETH_TXN', '3': 'ETH_RXP', '6': 'ETH_RXN',
         '4': '3V3_ETH', '5': 'ETH_RCT', '7': 'GND',
         '9': 'POE_VP', '10': 'POE_VN',
         '13': 'LED_LINK_A', '14': 'ETH_LINK', '11': 'LED_ACT_A', '12': 'ETH_ACT',
         'SH': 'GND',
     }, variante='eth', verificar='patillaje de los LED (11-14) y del pin 7 con la hoja de Abracon')
R('R88', '330R', '3V3_ETH', 'LED_LINK_A', variante='eth')
R('R89', '330R', '3V3_ETH', 'LED_ACT_A', variante='eth')

# ---------------------------------------------------------------- Modem
block('Conector de modem 4G (placa SIMCom A7670E)')
# Conector propio 2x5 con llave; cable adaptador a la placa del A7670E.
# MOD_VIO es la referencia de nivel logico del lado del modem (1,8 V del
# modulo desnudo o 3,3 V si la placa ya adapta niveles).
part('J9', 'Connector_Generic:Conn_02x05_Odd_Even', 'Modem A7670E',
     'Connector_IDC:IDC-Header_2x05_P2.54mm_Vertical', {
         '1': 'VMOD', '2': 'VMOD', '3': 'GND', '4': 'GND',
         '5': 'MOD_TXD', '6': 'MOD_RXD', '7': 'MOD_PWRKEY', '8': 'MOD_STATUS',
         '9': 'MOD_VIO',
     }, variante='4g', nota='pin 10: RESET del modem, reservado')
part('#FLG10', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': 'VMOD'})
part('#FLG11', 'power:PWR_FLAG', 'PWR_FLAG', '', {'1': 'MOD_VIO'})
part('JP7', 'Jumper:SolderJumper_2_Open', 'VIO=3V3', SJ2, {'1': 'MOD_VIO', '2': '3V3'},
     variante='4g', nota='cerrar si la placa del modem no da su VIO')
part('U11', 'Logic_LevelTranslator:TXS0104ED', 'TXS0104ED', 'Package_SO:SOIC-14_3.9x8.7mm_P1.27mm', {
    '1': 'MOD_VIO', '2': 'MOD_TXD', '3': 'MOD_RXD', '4': 'MOD_STATUS', '7': 'GND', '8': 'MOD_VIO',
    '13': 'MOD_RX_3V3', '12': 'MOD_TX_3V3', '11': 'MOD_STATUS_3V3', '14': '3V3',
}, variante='4g')
C('C93', '100nF', 'MOD_VIO', 'GND', variante='4g')
C('C94', '100nF', '3V3', 'GND', variante='4g')
# PWRKEY en drenador abierto (el modulo lo lleva a VBAT con 50 k internos).
part('Q1', 'Transistor_FET:2N7002', '2N7002', 'Package_TO_SOT_SMD:SOT-23', {
    '1': 'MOD_PWRKEY_G', '2': 'GND', '3': 'MOD_PWRKEY'}, variante='4g')
R('R90', '1k', 'MOD_PWRKEY_CTL', 'MOD_PWRKEY_G', variante='4g')
R('R91', '100k', 'MOD_PWRKEY_G', 'GND', variante='4g')

# ---------------------------------------------------------------- Varios
block('Puntos de prueba y taladros')
for k, net in enumerate(['VIN', '5V_BUCK', '3V3', 'VMOD', 'GND'], start=1):
    part('TP%d' % k, 'Connector:TestPoint', net, TP, {'1': net})
for k in range(1, 5):
    part('H%d' % k, 'Mechanical:MountingHole', 'M3', 'MountingHole:MountingHole_3.2mm_M3', {})
