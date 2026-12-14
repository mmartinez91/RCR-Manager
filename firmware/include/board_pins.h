#pragma once
// =====================================================================
// Pinout Heltec WiFi LoRa 32 V3  (ESP32-S3FN8 + SX1262 + SSD1306)
// Verificado contra el esquematico oficial V3.x
// =====================================================================

// --- Radio SX1262 (SPI dedicado) -------------------------------------
#define PIN_LORA_SCK    9
#define PIN_LORA_MISO   11
#define PIN_LORA_MOSI   10
#define PIN_LORA_NSS    8
#define PIN_LORA_RST    12
#define PIN_LORA_BUSY   13
#define PIN_LORA_DIO1   14

// --- OLED SSD1306 128x64 (I2C) ---------------------------------------
#define PIN_OLED_SDA    17
#define PIN_OLED_SCL    18
#define PIN_OLED_RST    21

// Vext: alimentacion de periféricos externos + OLED. LOW = ON.
#define PIN_VEXT_CTRL   36
#define VEXT_ON         LOW
#define VEXT_OFF        HIGH

// --- Misc integrado --------------------------------------------------
#define PIN_LED         35   // LED blanco de usuario
#define PIN_BUTTON      0    // Boton PRG (activo a LOW)

// --- Medida de bateria ----------------------------------------------
// En la V3 el divisor de VBAT solo se conecta cuando ADC_CTRL esta a LOW.
#define PIN_VBAT_ADC    1
#define PIN_ADC_CTRL    37
