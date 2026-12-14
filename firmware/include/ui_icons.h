#pragma once
#include <stdint.h>

// =====================================================================
// Iconos de 8x8 para la barra inferior de pestanas.
//
// Formato XBM (bit 0 = pixel mas a la izquierda), que es lo que espera
// u8g2::drawXBM().
// edita el dibujo del script y vuelve a ejecutarlo.
//
// Coste: 8 iconos x 8 bytes = 64 bytes de flash.
// =====================================================================

// home
//    ##   
//   ####  
//  ##  ## 
// ##    ##
// # #### #
//   #  #  
//   #  #  
//   ####  
static const uint8_t ICON_HOME[8] = { 0x18, 0x3C, 0x66, 0xC3, 0xBD, 0x24, 0x24, 0x3C };

// link
//    #    
//    #    
//   ###   
//   ###   
//  #####  
//  #####  
// ####### 
// ####### 
static const uint8_t ICON_LINK[8] = { 0x08, 0x08, 0x1C, 0x1C, 0x3E, 0x3E, 0x7F, 0x7F };

// nodes
// ##   ## 
// ##   ## 
//   # #   
//    #    
//   # #   
//  #   #  
// ##   ## 
// ##   ## 
static const uint8_t ICON_NODES[8] = { 0x63, 0x63, 0x14, 0x08, 0x14, 0x22, 0x63, 0x63 };

// alarm
//    ##   
//   ####  
//  ###### 
//  ###### 
// ########
// ########
//         
//    ##   
static const uint8_t ICON_ALARM[8] = { 0x18, 0x3C, 0x7E, 0x7E, 0xFF, 0xFF, 0x00, 0x18 };

// cam
//         
//  #####  
// ##   ## 
// # ### # 
// # ### # 
// ##   ## 
//  #####  
//         
static const uint8_t ICON_CAM[8] = { 0x00, 0x3E, 0x63, 0x5D, 0x5D, 0x63, 0x3E, 0x00 };

// air
// ####### 
//  #####  
//   ###   
//    #    
//    #    
//   ###   
//  #####  
// ####### 
static const uint8_t ICON_AIR[8] = { 0x7F, 0x3E, 0x1C, 0x08, 0x08, 0x1C, 0x3E, 0x7F };

// sys
//   #  #  
//  ###### 
// ########
// ## ## ##
// ## ## ##
// ########
//  ###### 
//   #  #  
static const uint8_t ICON_SYS[8] = { 0x24, 0x7E, 0xFF, 0xDB, 0xDB, 0xFF, 0x7E, 0x24 };

// test
//    ##   
//    ##   
//   ####  
//   #  #  
//  ##  ## 
//  ## ### 
// ########
// ########
static const uint8_t ICON_TEST[8] = { 0x18, 0x18, 0x3C, 0x24, 0x66, 0x76, 0xFF, 0xFF };
