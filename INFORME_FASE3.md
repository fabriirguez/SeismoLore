# SeismoLore — Informe Fase 3
## Modo 3: reproducción de terremotos recientes del USGS + endurecimiento de estabilidad

---

## 1. Objetivo de la Fase 3

Partiendo del sistema de la Fase 2 (Modo 1 — sensor físico en vivo; Modo 2 — repertorio
de 4 terremotos históricos pre-cacheados), la Fase 3 añade el **Modo 3**: permitir que el
usuario seleccione **cualquier terremoto reciente del catálogo USGS** mostrado en el mapa
(últimas 24 h) y **reproduzca su forma de onda real** en el Arduino, igual que un preset.

Adicionalmente, durante la Fase 3 se realizó un trabajo de **endurecimiento de la
estabilidad** del conjunto, motivado por cuelgues intermitentes del Arduino detectados al
encadenar reproducciones.

---

## 2. Arquitectura: componentes modificados

| Capa | Archivo | Cambio |
|---|---|---|
| Servicio de waveforms | `backend/python/waveform_service.py` | Endpoint `GET /event?id=<usgs_id>` |
| Backend | `backend/server.js` | Endpoint `POST /api/replay/start_event` + *watchdog* de auto-recuperación |
| Frontend | `frontend/src/App.jsx` / `App.css` | Botón "Reproducir este terremoto" en el popup del mapa + diferenciación visual de detecciones USGS |
| Firmware | `arduino/sketch3_multimodo/sketch3_multimodo.ino` | Endurecimiento (timeout I2C, servo gradual + *detach*, buzzer acotado) |

El flujo de datos del Modo 3 reutiliza por completo la cadena de streaming serie del Modo 2:

```
Mapa (clic) → POST /api/replay/start_event → GET /event (Python: USGS + FDSN)
   → streaming muestra a muestra por serie → FSM del Arduino → detección JSON
   → backend la guarda en SQLite → tarjeta en el frontend
```

---

## 3. Implementación

### 3.1. Python — `GET /event?id=<usgs_id>`
1. Consulta los metadatos del evento en el catálogo USGS
   (`fdsnws-event`, formato GeoJSON): latitud, longitud, hora de origen, magnitud, lugar.
2. Con esos metadatos descarga la waveform del **FDSN (EarthScope/IRIS)** reutilizando la
   misma lógica que los presets: búsqueda de estaciones por radio desde el epicentro,
   iteración por proximidad probando canales hasta encontrar uno con datos, *detrend* y
   remuestreo a 100 Hz.
3. Devuelve el **mismo formato JSON que `/preset/<id>`** (cuentas crudas int16/int32 +
   magnitud + metadatos), con `source: "USGS-FDSN-live"`.
4. Caché en disco: `backend/python/cache/events/<usgs_id>.json` (idéntico al de presets).

Manejo de errores: `404 event_not_found`, `503 no_station_data`,
`503 waveform_not_available_yet` (con `retry_after_minutes`, por heurística de edad del
evento < 60 min).

### 3.2. Backend Node — `POST /api/replay/start_event`
Espejo de `/api/replay/start` pero pidiendo `/event` en lugar de `/preset`. Reutiliza el
mismo `replayState` y la misma máquina `streamReplay`, de modo que el frontend no cambia su
lógica de *polling* de progreso. Propaga los errores específicos 503 del servicio Python.

### 3.3. Frontend
- Botón **"▶ Reproducir este terremoto"** en el popup de cada marcador USGS del mapa.
- Al pulsar: lanza el replay, cierra el popup, muestra la barra de progreso con
  "Terremoto USGS: {lugar}" y refresca el listado al terminar.
- Las detecciones de tipo evento USGS se distinguen en el panel con el chip **"USGS · {id}"**
  (frente a "REPLAY · {preset}" de los históricos).

---

## 4. Decisiones de diseño relevantes

1. **El escalado a m/s² se mantiene en el backend Node, no en Python.** El servicio Python
   devuelve cuentas crudas del sismómetro; el backend rectifica (módulo) y normaliza el pico
   a `magnitud_real × 2.2` m/s² antes de hacer *streaming*. Esto evita un doble escalado y
   permite reutilizar la máquina de streaming del Modo 2 sin modificarla.
2. **La etiqueta enviada al Arduino es el `usgs_id` sin prefijo**, ya que el sketch separa el
   comando `REPLAY_START:<etiqueta>:<n>` por el primer `:`. El frontend identifica un evento
   USGS comprobando que su `preset` no pertenece a la lista de presets conocidos.
3. **Duración de la ventana proporcional a la magnitud** (entre 120 y 300 s), porque los
   eventos arbitrarios no traen duración predefinida como los presets.
4. **Corrección de formato USGS:** al consultar por `eventid`, el servicio USGS devuelve una
   `Feature` única (no un `FeatureCollection`); se contemplan ambos casos.

---

## 5. Optimización del camino de eventos

El primer barrido reveló que los eventos pequeños/remotos eran lentos y, en algún caso,
devolvían waveforms casi vacías (p. ej. 191 muestras ≈ 1,9 s). Se aplicó (solo al camino de
eventos, sin afectar a los presets):

- **Tope de 12 estaciones** (antes 25) para acotar el peor caso de tiempo.
- **Filtro de calidad por duración de señal** (`min_span = min(30 s, duración × 0,5)`) en
  lugar de por número de muestras. Filtrar por segundos es robusto al *sample-rate*: un canal
  lento (LH a 1 Hz) tiene pocas muestras pero traza completa, mientras que el "casi vacío" se
  descarta correctamente.

Resultado: tras la optimización, el evento que devolvía 191 muestras pasó a devolver una
waveform completa (12.999 muestras de la estación AK.BESE).

---

## 6. Endurecimiento de estabilidad (problemas encontrados y resueltos)

Durante las pruebas se detectaron **cuelgues intermitentes** del Arduino. El diagnóstico
identificó varias causas, todas resueltas por software (sin modificar el hardware):

| Problema | Causa | Solución |
|---|---|---|
| El Arduino se quedaba mudo tras un replay | El servo, al moverse de golpe, provocaba un *brownout* (caída de tensión) en alimentación USB | Movimiento **gradual** del servo (`moverServoSuave`, pasos de 2°) + **`detach()`** tras moverse (solo consume durante el giro) |
| Detección perdida + FSM atascada en ONDA_S | En eventos con onda S tardía y traza corta, el *timeout* de 90 s no llegaba a dispararse y el `REPLAY_END` se perdía por saturación del buffer RX | El backend **espera a drenar el buffer y reenvía `REPLAY_END`** |
| Buzzer continuo molesto que obligaba a resetear | En Modo SENSOR el tono sonaba hasta el cierre (hasta 8 s) | Buzzer acotado a **ráfaga de 2 s** (Sensor) / 3 s (Replay) |
| Congelamiento del sketch en cualquier estado | Lectura I2C del MPU6050 bloqueante ante contacto intermitente (la librería `Wire` no tiene *timeout* por defecto) | **`Wire.setWireTimeout(25 ms, reset)`**: la lectura falla y el bus se resetea en vez de colgar el loop |
| Recuperación manual constante | — | **Watchdog en el backend**: si el Arduino lleva > 6 s mudo fuera de un replay, reabre el puerto (reset por DTR) y lo recupera solo en ~8 s |

La detección se emite **antes** de mover los actuadores, de modo que el resultado llega al
backend aunque un actuador provoque un fallo posterior.

---

## 7. Validación y resultados

### 7.1. Eventos USGS reproducidos de extremo a extremo (con Arduino)

| Evento (USGS id) | Lugar | Mag. catálogo | Mag. Arduino | Amplitud | Estación FDSN |
|---|---|---|---|---|---|
| us6000szxh | La Paz, Filipinas | M5.0 | **M5** | 11.0 m/s² | IU.DAV (Davao) |
| us6000swmi | Farkhār, Afganistán | M4.1 | M5 | 9.02 m/s² | TJ.MANEM |
| us6000szjs | Nagqu, China | M5.1 | **M5** | 11.22 m/s² | IC.LSA (Lhasa) |

En el evento de Nagqu se observó la secuencia completa esperada: LEDs apagados durante el
ruido previo → **onda P (amarillo) al ~47 %** de la traza → **onda S (rojo) al ~48 %** →
detección al cierre, con el Arduino estable después (sin cuelgue, *watchdog* sin actuar).

### 7.2. Tiempo de descarga (primera vez, sin caché)
- Eventos **M ≥ 4.5: 3–18 s** (válido para demo en directo).
- Eventos **M 2.5–4: 27–43 s** (más lentos; ver limitaciones).

### 7.3. Disponibilidad de waveform
En los eventos M ≥ 4.5 probados, disponibilidad efectiva del 100 %. Los eventos muy pequeños
o remotos pueden no tener estación cercana con datos (`no_station_data`).

---

## 8. Limitaciones conocidas

1. **Magnitud del Arduino como proxy, no medición independiente.** El backend escala el pico
   a `magnitud_catálogo × 2.2`; el sketch lo clasifica. El resultado sigue al catálogo (cuadra
   bien en M ≥ 4.5) pero se "infla" en los pequeños (un M2.7 sale como ~M4) y satura en los
   muy grandes (M ≥ 8 → M7, tope de la escala del firmware).
2. **Latencia FDSN.** La forma de onda de un terremoto tarda de minutos a horas en archivarse;
   un evento de hace pocos minutos puede devolver `waveform_not_available_yet`.
3. **Eventos pequeños lentos** (~30–43 s de descarga) por la búsqueda secuencial de estación.
4. **Estabilidad del hardware.** Los cuelgues quedaron mitigados por software (timeout I2C +
   servo gradual/detach + watchdog), no eliminados de raíz; el remedio físico definitivo sería
   un condensador mayor (470–1000 µF) o alimentación externa del servo.

---

## 9. Conclusión

La Fase 3 cierra el sistema de tres modos previsto: al sensor físico (Modo 1) y al repertorio
histórico (Modo 2) se suma la capacidad de **reproducir en el hardware cualquier terremoto
reciente del catálogo USGS** seleccionándolo desde el mapa, descargando su waveform real del
FDSN en (casi) tiempo real. El trabajo de endurecimiento hace el conjunto **fiable y
auto-recuperable** para una demostración en vivo. La validación end-to-end se realizó con
eventos reales (Filipinas, Afganistán y China), con magnitudes coherentes con el catálogo y el
Arduino estable durante todo el ciclo.
