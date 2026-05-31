// ===========================================================================
//  SeismoLore - Sketch 3: firmware multi-modo (SENSOR + REPLAY)
// ===========================================================================
//  Dos modos seleccionables por Serial:
//    - SENSOR  (por defecto): lee el MPU6050 a 100 Hz y detecta sismos reales.
//    - REPLAY  (por comando): recibe muestras del backend (waveforms USGS
//              remuestreadas a 100 Hz por el servicio Python) y las pasa por
//              la MISMA FSM y la MISMA clasificación que el modo SENSOR.
//
//  MAPA DE PINES (no cambiar sin actualizar el cableado físico):
//    LCD 16x2 paralelo : RS=12  EN=11  D4=4  D5=3  D6=A1  D7=A0
//    LED verde         : D5
//    LED amarillo      : D6
//    LED rojo          : D7
//    Buzzer pasivo     : D8
//    Servo SG90        : D9   (con condensador 100uF entre VCC y GND)
//    MPU6050 (I2C)     : SDA=A4  SCL=A5  VCC=5V  GND=GND
//
//  Nota de timers (Arduino UNO): Servo usa Timer1 (pines 9/10), tone() usa
//  Timer2 (pines 3/11). El LCD escribe esos pines por digitalWrite, así que no
//  hay conflicto de PWM. Servo y buzzer pueden convivir.
//
//  PROTOCOLO SERIAL (backend -> Arduino), una orden por línea terminada en \n:
//    REPLAY_START:<preset_id>:<total_samples>   -> entra en REPLAY, resetea FSM
//    SAMPLE:<float>                             -> una muestra del módulo
//    REPLAY_END                                 -> fin de trama, vuelve a SENSOR
//    PING                                       -> responde PONG
//  Cualquier línea con otro prefijo se ignora.
//
//  SALIDA SERIAL (Arduino -> backend):
//    Modulo:X.XXX                               -> stream para Serial Plotter
//                                                  (solo en modo SENSOR)
//    {"event":"detection","mode":"sensor",...}  -> detección en modo SENSOR
//    {"event":"detection","mode":"replay",...,"preset":"<id>"} -> en REPLAY
//    PONG                                       -> respuesta a PING
// ===========================================================================

#include <Wire.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include <LiquidCrystal.h>
#include <Servo.h>

// --------------------------- Pines -----------------------------------------
#define PIN_LED_VERDE     5
#define PIN_LED_AMARILLO  6
#define PIN_LED_ROJO      7
#define PIN_BUZZER        8
#define PIN_SERVO         9

LiquidCrystal lcd(12, 11, 4, 3, A1, A0);  // RS, EN, D4, D5, D6, D7
Adafruit_MPU6050 mpu;
Servo servoAguja;

// --------------------------- Parámetros de detección -----------------------
const float UMBRAL_P = 0.5;            // m/s²: dispara la onda P (IDLE -> ONDA_P)
const float UMBRAL_S = 2.0;            // m/s²: dispara la onda S (ONDA_P -> ONDA_S)
const float UMBRAL_CALMA = 0.5;        // m/s²: por debajo se considera "quieto"

const unsigned long TIMEOUT_P_MS   = 5000;  // sin onda S en 5 s -> falsa alarma
// Tope de seguridad dentro de ONDA_S, adaptativo por modo:
//  - SENSOR: 8 s basta para un golpe a la mesa.
//  - REPLAY: 90 s para waveforms reales con codas largas (60-120 s); cerrar a
//    los 8 s capturaría solo la fase P y perdería el pico principal del envelope.
#define TIMEOUT_S_MS_SENSOR 8000UL
#define TIMEOUT_S_MS_REPLAY 90000UL
const unsigned long CALMA_FIN_MS   = 800;   // calma sostenida -> fin del evento (igual en ambos modos)

const unsigned long PERIODO_MS     = 10;    // 100 Hz de muestreo en SENSOR
const unsigned long PASO_REPLAY_MS = 10;    // cada muestra REPLAY = 10 ms (100 Hz)

const int N_CALIB = 200;               // 200 muestras * 10 ms = 2 s de calibración

// --------------------------- Estado global ---------------------------------
enum Modo   { SENSOR, REPLAY };
enum Estado { IDLE, ONDA_P, ONDA_S, FINALIZADO };

Modo   modo   = SENSOR;
Estado estado = IDLE;

float offX = 0, offY = 0, offZ = 0;    // offsets de calibración (incluye gravedad)
float vMax = 0;                        // pico máximo del evento (amplitud)
unsigned long tInicioP = 0;            // instante de la onda P (ms o reloj virtual)
unsigned long tInicioS = 0;            // instante de la onda S
unsigned long tCalmaDesde = 0;         // cuándo empezó la calma sostenida

unsigned long relojReplay = 0;         // reloj virtual del modo REPLAY (ms)
unsigned long tUltimaMuestra = 0;      // control de cadencia del modo SENSOR

bool replayFinalizado = false;         // ya se emitió detección, ignora SAMPLE
char presetActual[24] = "";            // id del preset en curso (para el JSON)
long totalSamples = 0;                 // nº de muestras anunciado (informativo)

// Buffer no bloqueante para reensamblar líneas Serial fragmentadas.
char bufSerial[64];
uint8_t bufIdx = 0;

// ===========================================================================
//  Utilidades de actuadores
// ===========================================================================
void setLEDs(bool verde, bool amarillo, bool rojo) {
  digitalWrite(PIN_LED_VERDE,    verde    ? HIGH : LOW);
  digitalWrite(PIN_LED_AMARILLO, amarillo ? HIGH : LOW);
  digitalWrite(PIN_LED_ROJO,     rojo     ? HIGH : LOW);
}

// Clasificación Richter por umbrales de amplitud (m/s²).
int clasificarRichter(float amp) {
  if (amp < 0.5)  return 0;
  if (amp < 1.0)  return 1;
  if (amp < 2.0)  return 2;
  if (amp < 4.0)  return 3;
  if (amp < 7.0)  return 4;
  if (amp < 12.0) return 5;
  if (amp < 18.0) return 6;
  return 7;
}

// Pinta la línea 1 del LCD sin tocar la línea 0 (cabecera).
void lcdLinea1(const char *txt) {
  lcd.setCursor(0, 1);
  lcd.print("                ");   // limpia 16 columnas
  lcd.setCursor(0, 1);
  lcd.print(txt);
}

void lcdCabecera(const char *txt) {
  lcd.setCursor(0, 0);
  lcd.print("                ");
  lcd.setCursor(0, 0);
  lcd.print(txt);
}

// Mueve el servo GRADUALMENTE (pasos de 2° cada 15 ms) en vez de un latigazo
// instantáneo. El movimiento brusco a 90° pega un pico de corriente que, con
// alimentación USB y el cap de 100µF, a veces hunde el voltaje y cuelga la placa.
// Moviéndolo despacio el pico baja mucho y se evita el brownout, manteniendo el
// servo conectado y funcional.
void moverServoSuave(int destino) {
  if (destino < 0) destino = 0;
  if (destino > 180) destino = 180;
  servoAguja.attach(PIN_SERVO);             // alimenta el servo SOLO durante el giro
  int pos = servoAguja.read();              // última posición escrita
  while (pos != destino) {
    if (pos < destino) pos = (destino - pos >= 2) ? pos + 2 : destino;
    else               pos = (pos - destino >= 2) ? pos - 2 : destino;
    servoAguja.write(pos);
    delay(15);
  }
  delay(60);                                // deja que termine de llegar
  servoAguja.detach();                      // lo suelta: no consume al sostener -> menos brownout
}

// Respuesta sonora/mecánica según magnitud (común a ambos modos).
// OJO: usa delays cortos para espaciar los pitidos -> bloquea ~1 s. En SENSOR
// no pasa nada; en REPLAY ese intervalo no lee muestras (ver notas de entrega).
void actuar(int M) {
  if (M >= 6) {
    moverServoSuave(90);
    for (int i = 0; i < 5; i++) { tone(PIN_BUZZER, 2000, 150); delay(220); }
  } else if (M >= 4) {
    moverServoSuave(45);
    for (int i = 0; i < 3; i++) { tone(PIN_BUZZER, 1000, 150); delay(220); }
  }
}

// ===========================================================================
//  Calibración inicial: 2 s de MPU6050 quieto -> offset estático por eje.
//  Durante la calibración parpadea el LED amarillo.
// ===========================================================================
void calibrar() {
  float sx = 0, sy = 0, sz = 0;
  for (int i = 0; i < N_CALIB; i++) {
    sensors_event_t a, g, t;
    mpu.getEvent(&a, &g, &t);
    sx += a.acceleration.x;
    sy += a.acceleration.y;
    sz += a.acceleration.z;
    setLEDs(false, (i % 20 < 10), false);   // parpadeo amarillo ~5 Hz
    delay(10);
  }
  offX = sx / N_CALIB;
  offY = sy / N_CALIB;
  offZ = sz / N_CALIB;
}

// Lectura del MPU6050 con offsets aplicados -> módulo de aceleración dinámica.
float leerModulo() {
  sensors_event_t a, g, t;
  mpu.getEvent(&a, &g, &t);
  float x = a.acceleration.x - offX;
  float y = a.acceleration.y - offY;
  float z = a.acceleration.z - offZ;
  return sqrt(x * x + y * y + z * z);
}

// ===========================================================================
//  FSM compartida.  Recibe el módulo y un instante de tiempo (real en SENSOR,
//  virtual en REPLAY) para que la lógica sea idéntica en ambos modos.
//  Al cerrar el evento deja estado = FINALIZADO; el post-procesado (espera,
//  reset del servo, vuelta a IDLE) lo hace manejarFinalizado().
// ===========================================================================
void volverIdle() {
  estado = IDLE;
  noTone(PIN_BUZZER);
  // En SENSOR el verde marca reposo; en REPLAY el verde permanece apagado.
  setLEDs(modo == SENSOR, false, false);
}

void emitirDeteccion(float amp, unsigned long dt, int M) {
  Serial.print(F("{\"event\":\"detection\",\"mode\":\""));
  Serial.print(modo == SENSOR ? F("sensor") : F("replay"));
  Serial.print(F("\",\"magnitude\":"));
  Serial.print(M);
  Serial.print(F(",\"amplitude\":"));
  Serial.print(amp, 3);
  Serial.print(F(",\"delta_t_ms\":"));
  Serial.print(dt);
  if (modo == REPLAY) {
    Serial.print(F(",\"preset\":\""));
    Serial.print(presetActual);
    Serial.print(F("\""));
  }
  Serial.println(F("}"));
}

void cerrarEvento() {
  noTone(PIN_BUZZER);
  float amp = vMax;
  unsigned long dt = tInicioS - tInicioP;   // intervalo P-S
  int M = clasificarRichter(amp);

  setLEDs(false, false, true);              // rojo fijo durante el aviso

  // Emitir la detección PRIMERO: así el backend la recibe siempre, aunque el
  // movimiento del servo en actuar() provoque un brownout que cuelgue la placa.
  // (El servo del kit a veces hunde el voltaje pese al cap de 100µF.)
  emitirDeteccion(amp, dt, M);
  estado = FINALIZADO;

  // Cosmético después (LCD + actuadores). Si la placa glitchea aquí, la
  // detección ya viajó al backend y la demo no se pierde.
  char ampStr[8];
  dtostrf(amp, 0, 2, ampStr);
  char l1[17];
  snprintf(l1, sizeof(l1), "M=%d A=%s", M, ampStr);
  lcdLinea1(l1);
  actuar(M);                                // servo + pitidos según magnitud
}

void fsmProcesar(float modulo, unsigned long tAhora) {
  switch (estado) {

    case IDLE:
      if (modulo > UMBRAL_P) {
        estado   = ONDA_P;
        tInicioP = tAhora;
        vMax     = modulo;
        tCalmaDesde = 0;
        setLEDs(false, true, false);        // amarillo = onda P
        lcdLinea1("Onda P...");
      }
      break;

    case ONDA_P:
      if (modulo > vMax) vMax = modulo;
      if (modulo > UMBRAL_S) {
        estado   = ONDA_S;
        tInicioS = tAhora;
        tCalmaDesde = 0;
        setLEDs(false, false, true);        // rojo = onda S
        // SENSOR: alarma continua (los eventos duran segundos). REPLAY: ráfaga
        // de 3 s al entrar en onda S (un "¡terremoto!" dramático para la demo) y
        // luego silencio, porque la fase S del replay dura ~85 s y un tono
        // continuo sería una sirena insufrible. Ninguna bloquea: tone() usa
        // Timer2 y la variante con duración se apaga sola. Los pitidos de
        // confirmación al finalizar (actuar) se mantienen en ambos modos.
        if (modo == SENSOR) tone(PIN_BUZZER, 1500, 2000);  // ráfaga 2 s (antes continuo: molestaba y obligaba a resetear)
        else                tone(PIN_BUZZER, 1500, 3000);  // ráfaga de 3 s
        lcdLinea1("Onda S!");
      } else if (tAhora - tInicioP > TIMEOUT_P_MS) {
        volverIdle();                        // falsa alarma: P sin S
        lcdLinea1(modo == SENSOR ? "Modo SENSOR" : "Modo REPLAY");
      }
      break;

    case ONDA_S:
      if (modulo > vMax) vMax = modulo;
      if (modulo < UMBRAL_CALMA) {
        if (tCalmaDesde == 0) tCalmaDesde = tAhora;
        if (tAhora - tCalmaDesde >= CALMA_FIN_MS) cerrarEvento();
      } else {
        tCalmaDesde = 0;
      }
      // El cierre limpio sigue siendo por calma (arriba); este timeout es solo
      // el tope de seguridad si la coda no decae nunca. Adaptativo por modo.
      // (bloque propio para que la declaración no cruce el siguiente 'case')
      {
        unsigned long timeoutS = (modo == REPLAY) ? TIMEOUT_S_MS_REPLAY : TIMEOUT_S_MS_SENSOR;
        if (estado == ONDA_S && tAhora - tInicioS > timeoutS) {
          cerrarEvento();                    // tope de seguridad
        }
      }
      break;

    case FINALIZADO:
      break;   // gestionado por manejarFinalizado()
  }
}

// Post-procesado tras FINALIZADO. Distinto según modo.
void manejarFinalizado() {
  if (modo == SENSOR) {
    delay(2000);              // mantiene el aviso visible 2 s
    moverServoSuave(0);      // vuelta a reposo gradual (sin pico de corriente)
    volverIdle();
    lcdLinea1("Modo SENSOR");
  } else {
    // REPLAY: no bloqueamos 2 s (llegarían más muestras). Dejamos el servo en
    // su posición y marcamos finalizado; las SAMPLE siguientes se ignoran hasta
    // recibir REPLAY_END, que repone servo y vuelve a SENSOR.
    replayFinalizado = true;
    estado = IDLE;
  }
}

// ===========================================================================
//  Modo REPLAY: entrada, inyección de muestras y salida.
// ===========================================================================
void iniciarReplay(const char *preset, long total) {
  modo = REPLAY;
  estado = IDLE;
  replayFinalizado = false;
  relojReplay = 0;
  vMax = 0;
  tCalmaDesde = 0;
  totalSamples = total;
  strncpy(presetActual, preset, sizeof(presetActual) - 1);
  presetActual[sizeof(presetActual) - 1] = '\0';

  noTone(PIN_BUZZER);
  setLEDs(false, false, false);            // verde apagado en REPLAY
  lcdCabecera("SeismoLore v2");
  lcdLinea1("Replay...");
}

void terminarReplay() {
  if (modo == REPLAY) {
    // Si la trama acaba con el evento aún abierto, lo cerramos con lo acumulado.
    if (!replayFinalizado && (estado == ONDA_P || estado == ONDA_S)) {
      if (estado == ONDA_P) tInicioS = tInicioP;  // nunca hubo S -> deltaT=0
      cerrarEvento();
    }
  }
  modo = SENSOR;
  replayFinalizado = false;
  relojReplay = 0;
  presetActual[0] = '\0';
  moverServoSuave(0);        // vuelta a reposo gradual (sin pico de corriente)
  volverIdle();
  lcdCabecera("SeismoLore v2");
  lcdLinea1("Modo SENSOR");
}

// ===========================================================================
//  Parser de comandos Serial (no bloqueante, tolerante a fragmentación).
// ===========================================================================
void ejecutarComando(char *linea) {
  if (strncmp(linea, "PING", 4) == 0) {
    Serial.println(F("PONG"));
  }
  else if (strncmp(linea, "REPLAY_START:", 13) == 0) {
    char *p = linea + 13;
    char *sep = strchr(p, ':');
    long total = 0;
    if (sep) { *sep = '\0'; total = atol(sep + 1); }
    iniciarReplay(p, total);
  }
  else if (strncmp(linea, "SAMPLE:", 7) == 0) {
    if (modo == REPLAY && !replayFinalizado) {
      float v = atof(linea + 7);
      relojReplay += PASO_REPLAY_MS;
      fsmProcesar(v, relojReplay);
      if (estado == FINALIZADO) manejarFinalizado();
    }
  }
  else if (strncmp(linea, "REPLAY_END", 10) == 0) {
    terminarReplay();
  }
  // Cualquier otra línea se ignora.
}

void procesarSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      if (bufIdx > 0) {
        bufSerial[bufIdx] = '\0';
        ejecutarComando(bufSerial);
        bufIdx = 0;
      }
    } else if (bufIdx < sizeof(bufSerial) - 1) {
      bufSerial[bufIdx++] = c;
    } else {
      bufIdx = 0;   // línea demasiado larga: descartar para no desbordar
    }
  }
}

// ===========================================================================
//  setup / loop
// ===========================================================================
void setup() {
  Serial.begin(115200);

  pinMode(PIN_LED_VERDE, OUTPUT);
  pinMode(PIN_LED_AMARILLO, OUTPUT);
  pinMode(PIN_LED_ROJO, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT);
  setLEDs(false, false, false);

  servoAguja.attach(PIN_SERVO);
  servoAguja.write(0);
  delay(200);
  servoAguja.detach();        // arranca suelto; moverServoSuave lo reengancha al girar

  lcd.begin(16, 2);
  lcdCabecera("SeismoLore v2");
  lcdLinea1("Calibrando...");

  Wire.begin();
  // Timeout del bus I2C: si una lectura del MPU6050 se atasca (contacto flojo en
  // protoboard), por defecto la librería Wire se cuelga PARA SIEMPRE y congela todo
  // el sketch. Con timeout, la lectura falla en 25 ms, resetea el bus y el loop
  // sigue. Es la causa más probable de los "se queda en rojo y hay que resetear".
  Wire.setWireTimeout(25000 /*us*/, true /*reset_on_timeout*/);
  if (!mpu.begin()) {
    lcdLinea1("Sensor ERROR");
    Serial.println(F("ERROR: MPU6050 no encontrado"));
    while (true) { setLEDs(false, false, true); delay(200);
                   setLEDs(false, false, false); delay(200); }
  }
  mpu.setAccelerometerRange(MPU6050_RANGE_2_G);
  mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);

  calibrar();

  modo = SENSOR;
  estado = IDLE;
  setLEDs(true, false, false);             // verde = reposo
  lcdLinea1("Modo SENSOR");
  Serial.println(F("SeismoLore v2 listo (modo SENSOR)"));
}

void loop() {
  procesarSerial();   // en REPLAY, aquí se inyectan las SAMPLE a la FSM

  if (modo == SENSOR) {
    unsigned long ahora = millis();
    if (ahora - tUltimaMuestra >= PERIODO_MS) {
      tUltimaMuestra = ahora;

      float modulo = leerModulo();
      Serial.print(F("Modulo:"));          // stream para Serial Plotter
      Serial.println(modulo, 3);

      fsmProcesar(modulo, ahora);
      if (estado == FINALIZADO) manejarFinalizado();
    }
  }
}
