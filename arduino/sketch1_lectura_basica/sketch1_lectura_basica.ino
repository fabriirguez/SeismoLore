#include <Wire.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_Sensor.h>
#include <LiquidCrystal.h>

// LCD en modo paralelo (el LCD del kit oficial no tiene backpack I2C)
// Pines: RS=12, EN=11, D4=4, D5=3, D6=A1, D7=A0
// (evitamos los pines 5-7 porque los necesitamos para LEDs y 8-9 para buzzer/servo)
LiquidCrystal lcd(12, 11, 4, 3, A1, A0);

Adafruit_MPU6050 mpu;

void setup() {
  Serial.begin(115200);
  Wire.begin();

  lcd.begin(16, 2);
  lcd.setCursor(0, 0);
  lcd.print("SeismoLore v1");

  // Intentar inicializar el MPU6050
  if (!mpu.begin()) {
    lcd.setCursor(0, 1);
    lcd.print("Sensor ERROR");
    Serial.println("ERROR: MPU6050 no encontrado");
    while (1) delay(10);
  }

  mpu.setAccelerometerRange(MPU6050_RANGE_2_G);
  mpu.setFilterBandwidth(MPU6050_BAND_21_HZ);

  lcd.setCursor(0, 1);
  lcd.print("Sensor OK!");
  Serial.println("MPU6050 inicializado correctamente");
  delay(1500);
  lcd.clear();
}

void loop() {
  sensors_event_t a, g, temp;
  mpu.getEvent(&a, &g, &temp);

  // Calcular módulo de aceleración dinámica (sin gravedad)
  float ax = a.acceleration.x;
  float ay = a.acceleration.y;
  float az = a.acceleration.z - 9.81;
  float modulo = sqrt(ax*ax + ay*ay + az*az);

  // Mostrar en LCD
  lcd.setCursor(0, 0);
  lcd.print("X:");
  lcd.print(ax, 1);
  lcd.print(" Y:");
  lcd.print(ay, 1);
  lcd.print("  ");

  lcd.setCursor(0, 1);
  lcd.print("Z:");
  lcd.print(az, 1);
  lcd.print(" M:");
  lcd.print(modulo, 2);
  lcd.print(" ");

 // Debug por Serial - valores brutos
  Serial.print("X:");
  Serial.print(a.acceleration.x, 2);
  Serial.print(" Y:");
  Serial.print(a.acceleration.y, 2);
  Serial.print(" Z:");
  Serial.print(a.acceleration.z, 2);
  Serial.print(" |Modulo:");
  Serial.println(modulo, 2);

  delay(100);
}