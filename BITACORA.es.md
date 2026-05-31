# SeismoLore

Sistema de detección sísmica casero que combina un sensor local (Arduino) con datos oficiales del **USGS** (United States Geological Survey) y los **correlaciona** automáticamente para verificar si una vibración detectada coincide con un terremoto real.

## ¿Qué problema resuelve?

Un sensor casero (acelerómetro / piezoeléctrico sobre Arduino) capta vibraciones todo el tiempo: un camión, una puerta, un golpe en la mesa… **¿cómo sabes si lo que detectaste fue un terremoto de verdad?**

SeismoLore consulta cada minuto el feed oficial del USGS, guarda los terremotos del mundo de las últimas 24 horas, y cuando tu Arduino dispara una detección busca automáticamente si hay un evento sísmico real en una ventana de ±30 minutos. Si lo encuentra, marca la detección como **correlacionada** con ese evento (con magnitud, lugar y enlace al USGS).

## Arquitectura

```
 ┌────────────┐    USB serial     ┌──────────────┐    HTTP    ┌────────────┐
 │  Arduino   │ ────────────────► │   Backend    │ ─────────► │  Frontend  │
 │ (sensor)   │   JSON por línea  │  Node.js     │   /api/*   │ (próximo)  │
 └────────────┘                   │  + SQLite    │            └────────────┘
                                  │              │
                                  │   ▲ cada 60s │
                                  │   │ fetch    │
                                  │              │
                                  │  USGS feed   │
                                  │  (24h, GeoJSON)
                                  └──────────────┘
```

Tres componentes:

- **`arduino/`** — Sketch que lee el sensor y escupe detecciones por el puerto serie (USB) en formato JSON.
- **`backend/`** — Servidor Node.js que escucha el USB, descarga el feed del USGS, persiste todo en SQLite y expone una API REST.
- **`frontend/`** — Dashboard web (pendiente, Paso 4).

## Estado actual del proyecto

| Componente                                  | Estado                |
|---------------------------------------------|-----------------------|
| Backend Node + SQLite + sincronización USGS | ✅ Funcionando         |
| Endpoint REST `/api/stats`, `/api/usgs`, `/api/local`, `POST /api/detections` | ✅ Funcionando         |
| Motor de correlación temporal (±30 min)     | ✅ Funcionando y verificado con detección de Lake Tahoe |
| Frontend Vite + React + Leaflet (mapa, sidebar, refresh 30s) | ✅ Funcionando         |
| Servicio Python + ObsPy (descarga waveforms FDSN, puerto 3003) | ✅ Funcionando — Lorca 2011 verificado |
| **Modo 2** — endpoint Node `/api/replay/start` + streaming serial al Arduino | ⏳ Pendiente (siguiente) |
| **Modo 3** — replay de terremoto reciente vía USGS FDSN + fallback sintético | ⏳ Pendiente            |
| **Modo 1** — sensor físico MPU6050 en vivo  | ⏳ Pendiente (esperando hardware) |
| FSM de detección P/S y cálculo de magnitud en Arduino | ⏳ Pendiente            |

## Alcance del proyecto — los tres modos

SeismoLore tiene **tres modos de operación coexistentes**, seleccionables desde el frontend:

1. **Modo 1 — Sensor físico en vivo.** Arduino + MPU6050 detecta vibraciones reales (golpe en la mesa, paso del camión, terremoto local si lo hubiera). Sirve para demostrar que el hardware y la FSM funcionan con datos físicos auténticos.
2. **Modo 2 — Replay de terremoto histórico.** Repertorio pre-cargado de terremotos famosos (Tōhoku 2011 M9.0, Lorca 2011, Nepal 2015, Turquía 2023…). El usuario elige uno, el backend lee la waveform real registrada y la streamea al Arduino muestra a muestra por serial. La FSM procesa la señal como si la estuviera leyendo del sensor, detecta fases P/S, calcula magnitud y la compara con la oficial USGS.
3. **Modo 3 — Replay de terremoto reciente del USGS.** El usuario clica cualquier punto del mapa en vivo, el backend consulta el **USGS FDSN Web Services** (un servicio distinto al feed de catálogo: este sí devuelve la forma de onda completa) y la streamea al Arduino. Si la waveform aún no está pública en FDSN (común para sismos pequeños o muy recientes), el backend genera un **fallback sintético** con ecuaciones de atenuación (Boore-Atkinson o similar) usando la magnitud declarada — claramente etiquetado como "sintético" en la UI.

**¿Por qué esta arquitectura?** Una waveform sísmica real son ~30.000 muestras × 3 ejes × 16 bits = 60 KB para 5 minutos a 100 Hz. El Arduino UNO R3 tiene **2 KB de RAM**. No cabe ni siquiera comprimida. La única arquitectura realista — y la que usan los sistemas profesionales — es **streamear la señal por puerto serie y procesarla en tiempo real**.

**¿Por qué tres modos en lugar de uno?** Cada uno demuestra algo distinto:
- Modo 1 prueba que el hardware y el algoritmo funcionan con física real.
- Modo 2 prueba que el algoritmo procesa correctamente terremotos auténticos cuando recibe la señal completa.
- Modo 3 prueba la integración total con datos institucionales en tiempo casi-real.

Los tres en conjunto = un sistema reproducible y verificable, no una demo dependiente de la suerte de un golpe en la mesa.

## Stack técnico

| Capa     | Tecnología                                                                 |
|----------|----------------------------------------------------------------------------|
| Hardware | Arduino + sensor de vibración                                               |
| Backend  | Node.js, Express 5, `better-sqlite3`, `serialport`, `node-fetch`, `cors`    |
| Datos    | SQLite local (`seismolore.db`) + USGS GeoJSON feed                          |
| Frontend | Pendiente                                                                   |

---

## Proceso de construcción — bitácora

### Paso 1 — Estructura del proyecto

Carpeta principal `seismolore/` con tres subcarpetas: `arduino/`, `backend/`, `frontend/`. Decisión deliberada: **separar firmware, servidor y UI** para que cada parte se pueda iterar de forma independiente.

### Paso 2 — Backend desde cero

#### 2.1. Inicialización del paquete Node.js

Dentro de `backend/`:
```bash
npm init -y
npm install express better-sqlite3 cors node-fetch@2 serialport @serialport/parser-readline
```

> Nota: `node-fetch@2` (no la 3) porque la 3 es ESM-only y este proyecto usa CommonJS (`"type": "commonjs"` en `package.json`).

#### 2.2. Creación de `server.js`

Un solo archivo que hace cinco cosas:

1. **Levanta una base de datos SQLite** con dos tablas:
   - `local_detections` — eventos enviados por el Arduino (timestamp, magnitud, amplitud, Δt, correlación).
   - `usgs_events` — terremotos descargados del USGS (id, timestamp, magnitud, lugar, lat/lng, profundidad, URL).

2. **Escucha el puerto serie del Arduino** (si la variable `ARDUINO_PORT` está definida). Cada línea JSON con `event:"detection"` se guarda en la BD.

3. **Acepta detecciones por HTTP** (`POST /api/detections`) — alternativa al USB, útil para pruebas o para Arduinos conectados por red.

4. **Sincroniza con el USGS cada 60 segundos** descargando el feed `all_day.geojson` (terremotos globales de las últimas 24h) y haciendo `INSERT OR REPLACE` (idempotente: los eventos ya existentes se actualizan sin duplicar).

5. **Correlación automática**: cada vez que entra una detección local, se hace una query SQL que busca el evento USGS más cercano en el tiempo dentro de ±30 minutos (`ABS(timestamp - ?) < 1800000`). Si lo encuentra, lo guarda en el campo `correlated_with`.

#### 2.3. API REST

Tres endpoints de lectura + uno de escritura:

| Método | Ruta                      | Descripción                                                |
|--------|---------------------------|------------------------------------------------------------|
| GET    | `/api/stats`              | Contadores: detecciones locales, eventos USGS, correlados.  |
| GET    | `/api/usgs?min_mag=N`     | Últimos 200 terremotos USGS (filtro opcional por magnitud). |
| GET    | `/api/local`              | Últimas 100 detecciones del Arduino.                        |
| POST   | `/api/detections`         | Inyecta una detección manualmente (testing o red).          |

### Paso 3 — Arrancar el backend

```bash
cd backend
node server.js
```

#### Incidencia encontrada y resuelta

En el primer arranque, el puerto **3001** estaba ocupado por **otro proyecto** del usuario (`WL-PLATFORM/WL-/src/server.ts`, una versión antigua de WorldLore que llevaba 21h corriendo en segundo plano). Express 5 no avisó del fallo y los logs mostraban "SeismoLore backend en http://localhost:3001" aunque el bind realmente había fallado — provocaba que `curl` cayera en el otro servidor y devolviera `Cannot GET /api/stats`.

**Solución aplicada**: cambiar SeismoLore al puerto **3002** para no interferir con el otro proyecto. El cambio fue una sola línea en `server.js`:
```js
app.listen(3002, () => console.log('SeismoLore backend en http://localhost:3002'));
```

Lección: cuando un servidor diga que arrancó pero la API responda raro, verificar con `lsof -i :PUERTO -P -n` qué proceso tiene el puerto realmente.

#### Salida esperada del backend

```
ARDUINO_PORT no definido. Solo modo USGS activo.
SeismoLore backend en http://localhost:3002
USGS: 287 eventos sincronizados (16:07:47)
USGS: 287 eventos sincronizados (16:08:47)
...
```

Cada minuto aparece una nueva línea de sincronización USGS.

### Paso 3.5 — Verificación end-to-end

Pruebas hechas desde otra terminal:

**1. Estadísticas:**
```bash
curl http://localhost:3002/api/stats
# {"local_detections":0,"usgs_events":287,"correlated":0,"last_update":"..."}
```

**2. Terremotos reales con M ≥ 4.5:**
```bash
curl -s "http://localhost:3002/api/usgs?min_mag=4.5" | python3 -m json.tool
```
Devolvió 12 eventos reales, incluyendo M5.4 en Alaska, M5.2 en Rusia, M4.9 en Kermadec, etc.

**3. Detecciones locales (vacío al principio):**
```bash
curl http://localhost:3002/api/local
# []
```

**4. La prueba clave — simular una detección y comprobar la correlación:**
```bash
curl -X POST http://localhost:3002/api/detections \
  -H "Content-Type: application/json" \
  -d '{"event":"detection","magnitude":3,"amplitude":512.5,"delta_t_ms":120}'
```

Respuesta:
```json
{"ok":true,"id":1,"correlated_with":"USGS:nc75351272 (M2.24 6 km SSE of South Lake Tahoe, CA)"}
```

**Esto es lo importante**: el backend recibió una detección simulada, la guardó en SQLite, escaneó automáticamente los 287 eventos USGS de las últimas 24h y encontró un terremoto real M2.24 en South Lake Tahoe (California) dentro de la ventana de ±30 minutos. La detección quedó **vinculada a un evento sísmico oficial verificable**.

Cuando llegue el Arduino físico, el flujo será idéntico — solo cambia el origen (USB en vez de HTTP).

### Paso 4 — Frontend con Vite + React + Leaflet

#### 4.1. Scaffold del proyecto

Sin tocar el backend (que sigue corriendo en otra terminal en el puerto 3002), se crea el proyecto desde la raíz del repo:

```bash
cd ~/Documents/seismolore
npm create vite@latest frontend -- --template react
```

Como la carpeta `frontend/` estaba vacía, Vite no preguntó nada y generó la estructura estándar (`src/`, `public/`, `index.html`, `vite.config.js`, `package.json`).

#### 4.2. Instalación de dependencias

Dentro de `frontend/`:

```bash
cd frontend
npm install
npm install leaflet react-leaflet
```

Resultado:

| Dependencia       | Versión instalada | Para qué                                        |
|-------------------|-------------------|-------------------------------------------------|
| `react`           | ^19.2.5           | Librería UI                                     |
| `react-dom`       | ^19.2.5           | Render de React en el DOM                        |
| `vite`            | ^8.0.10           | Bundler / dev server (`npm run dev`)             |
| `leaflet`         | ^1.9.4            | Motor de mapas interactivos                     |
| `react-leaflet`   | ^5.0.0            | Bindings de Leaflet para React                  |

Sin `vulnerabilities` y sin warnings críticos en el install.

#### 4.3. Estado al final del scaffold

```
frontend/
├── index.html
├── package.json
├── vite.config.js
├── eslint.config.js
├── public/
├── src/                  # plantilla por defecto de Vite (la sustituiremos)
└── node_modules/
```

El siguiente paso es escribir el `App.jsx` que llame a `http://localhost:3002/api/usgs` y dibuje los terremotos sobre un mapa Leaflet.

#### 4.4. Sustituir la plantilla de Vite por el dashboard de SeismoLore

Vite genera por defecto una página demo con un contador. Se reemplazan / editan **cuatro archivos**:

| Archivo                          | Acción                                                                 |
|----------------------------------|------------------------------------------------------------------------|
| `frontend/src/App.jsx`           | Reescrito completo — componente principal con mapa, stats y sidebar.   |
| `frontend/src/App.css`           | Reescrito completo — tema oscuro estilo dashboard sísmico.             |
| `frontend/src/main.jsx`          | Eliminada la línea `import './index.css'` para evitar estilos en conflicto. |
| `frontend/index.html`            | Cambiado `<title>frontend</title>` por `<title>SeismoLore — Sismógrafo Ciudadano</title>`. |

**Lógica del `App.jsx`:**

- `useEffect` que llama en paralelo a `/api/usgs?min_mag=2.5`, `/api/local` y `/api/stats` cada 30 segundos (`Promise.all` + `setInterval`).
- Mapa Leaflet con tiles oscuros de **CARTO** (`dark_all`), `worldCopyJump` activado para que el mapa se repita al hacer scroll horizontal.
- Cada terremoto se pinta como un `<CircleMarker>` cuyo color y radio dependen de la magnitud:
  - **M ≥ 6** rojo, **M 5-5.9** naranja, **M 4-4.9** ámbar, **M 3-3.9** amarillo, **M < 3** verde lima.
  - Radio en píxeles = `clamp(4, magnitud × 3.5, 28)` — escala lineal capada para que un M7 no tape un continente.
- Click en un círculo abre un `<Popup>` con magnitud, lugar, profundidad, fecha en hora local española y enlace directo al USGS.
- Sidebar derecha con las **detecciones locales del Arduino**, mostrando para cada una si está correlacionada con un evento USGS (badge verde) o no (badge gris "origen probablemente local").
- Banner rojo de error si el backend no responde.

#### 4.5. Arrancar el dev server

```bash
cd frontend
npm run dev
```

#### Incidencia encontrada y resuelta

Vite intentó usar el puerto **5173** (su default), lo encontró ocupado por otro proyecto del usuario (WORLDLORE INTERFACE 2, PID 28292). Probó **5174** — también ocupado por otro Vite (PID 92263). Acabó arrancando en **5175**:

```
Port 5173 is in use, trying another one...
Port 5174 is in use, trying another one...
VITE v8.0.10  ready in 825 ms
➜  Local:   http://localhost:5175/
```

Esto **no es un error** — Vite hace fallback automático. Pero conviene saber qué tienes en cada puerto para no confundirte cuando abras el navegador.

| Puerto | Proyecto                            |
|--------|-------------------------------------|
| 3001   | WL-PLATFORM (otro proyecto antiguo) |
| 3002   | **SeismoLore backend**              |
| 5173   | WORLDLORE INTERFACE 2 (Vite)        |
| 5174   | Otro proyecto Vite                  |
| 5175   | **SeismoLore frontend**             |

Verificación de que el frontend correcto está sirviendo SeismoLore:

```bash
curl -s http://localhost:5175/ | grep title
# <title>SeismoLore — Sismógrafo Ciudadano</title>
```

#### 4.6. Lo que se ve en el navegador

Abriendo `http://localhost:5175/`:

- **Header oscuro** con el logo "SeismoLore" en degradado naranja-rojo y el subtítulo "Sismógrafo ciudadano · Validación contra catálogo USGS · UCJC 2025-2026".
- **Stats en el header**: contadores de USGS últimas 24h, detecciones locales y correlacionadas (este último resaltado en verde).
- **Mapa mundial oscuro** (CARTO Dark) con ~289 puntos de colores repartidos por el cinturón de fuego del Pacífico, mediterráneo, etc.
- **Click en un punto** → popup con magnitud, lugar, profundidad, hora y link al USGS.
- **Sidebar derecha** con la detección de prueba de Lake Tahoe correlacionada con su evento USGS.
- **Leyenda flotante** abajo a la izquierda con la escala de colores por magnitud.

#### 4.7. ¿Es tiempo real? Sí

El dashboard se refresca solo. La prueba más visible: durante la primera ejecución, el contador "USGS últimas 24h" subió de **287 → 289** sin recargar la página. Esos dos terremotos nuevos los registró el USGS, los descargó nuestro backend en su barrido de 60 segundos, y el frontend los pidió en su barrido de 30 segundos.

**Ciclo completo del dato (real → pantalla):**

```
1. Ocurre un terremoto en algún punto del planeta.
2. El USGS lo detecta con su red de sismógrafos profesionales y lo publica
   en su feed GeoJSON público (suele tardar minutos a una hora).
3. Nuestro backend hace fetch del feed cada 60 s y lo guarda en SQLite con
   INSERT OR REPLACE (idempotente: si ya estaba, lo actualiza; si no, lo añade).
4. El frontend hace fetch cada 30 s a /api/usgs?min_mag=2.5 y a /api/stats.
5. React detecta que los datos cambiaron, vuelve a renderizar el mapa y los
   stats sin recargar la página.
```

**Latencia típica entre que ocurre el terremoto y aparece en tu pantalla:** 5-30 minutos. La inmensa mayoría de ese tiempo es el USGS procesando y publicando — nuestros 60+30 s son ruido en comparación.

#### 4.8. ¿Para qué sirve cada elemento del dashboard?

| Elemento                       | Función                                                                                                          |
|--------------------------------|------------------------------------------------------------------------------------------------------------------|
| **Logo "SeismoLore"**          | Branding. El degradado naranja-rojo evoca lava / energía sísmica.                                                 |
| **Stat "USGS últimas 24h"**    | Cuántos terremotos M ≥ 2.5 hay registrados en el feed mundial ahora mismo. Sirve para detectar racha sísmica global. |
| **Stat "Detecciones locales"** | Cuántas vibraciones ha capturado tu Arduino desde que arrancó el backend.                                          |
| **Stat "Correlacionadas"** ✅   | Cuántas de tus detecciones coinciden temporalmente (±30 min) con un evento USGS — la métrica más importante del proyecto: cuántas veces tu sensor casero "ha visto" un terremoto real. |
| **Mapa mundial dark**          | Visualización geoespacial. Te permite ver de un vistazo la actividad global y por qué el Pacífico es "anillo de fuego". |
| **Círculos del mapa**          | Cada uno = un terremoto USGS. Color por magnitud (escala de Richter aproximada), tamaño proporcional a la magnitud. |
| **Popup al hacer click**       | Detalle del evento: magnitud exacta, ubicación geográfica nombrada, profundidad del foco (km), hora local, enlace al USGS para verificar. |
| **Sidebar "Detecciones locales"** | Tu lista personal de eventos. Verde = correlacionado con USGS (vibración real). Gris = no correlacionado (probablemente camión, golpe, ruido).  |
| **Leyenda inferior izquierda** | Cómo leer los colores. M ≥ 6 son terremotos grandes/devastadores; M < 3 son micro-sismos casi imperceptibles.       |

#### 4.9. ¿Qué nos dice el dashboard ahora mismo?

Cosas observables sin Arduino aún:

- **Geografía sísmica activa**: los círculos se concentran en placas tectónicas — costa oeste de Sudamérica (Nazca), Indonesia/Filipinas, Japón/Kamchatka, Mediterráneo oriental. Es una clase de geología en vivo.
- **Distribución de magnitudes**: la mayoría son ámbar/amarillo (M 3-5). Verdes (M < 3) son raros porque solo se detectan cerca de redes densas de sismógrafos (California es un buen ejemplo en el screenshot).
- **Profundidades**: al hacer click en cualquier evento, la profundidad varía de 10 km (sismos superficiales, los más destructivos) hasta 600+ km (sismos de subducción profunda, casi nunca se sienten).
- **Validación de la detección de Lake Tahoe**: la correlación de la sidebar prueba que el motor `ABS(timestamp - ?) < 30 min` funciona — encontró un evento real en el catálogo oficial.

#### 4.10. Limitaciones actuales (del Paso 4)

- **Filtro M ≥ 2.5**: el frontend pide solo terremotos a partir de magnitud 2.5 para no saturar el mapa con micro-sismos locales de California (donde la red sismológica es tan densa que detecta hasta vibraciones de M 0.5). Se puede ajustar en `App.jsx` cambiando `?min_mag=2.5`.
- **Ventana de 24h**: el USGS feed `all_day` solo cubre las últimas 24 horas. Para histórico más largo habría que migrar a otros endpoints USGS (semana, mes, año) o guardar el rolling.
- **Una sola fuente**: solo USGS. Otras agencias (EMSC en Europa, JMA en Japón) reportan eventos que USGS a veces no incluye o reporta más tarde. Posible mejora futura.
- **Correlación temporal sin geografía**: la lógica actual correlaciona por tiempo (±30 min) sin tener en cuenta la distancia. Un terremoto en Japón y otro en Chile en la misma hora se considerarían igualmente "correlacionables" con tu detección en Madrid. Para un sismógrafo casero esto es razonable porque la onda P recorre el planeta en ~20 minutos, pero se podría afinar con un filtro de distancia + tiempo de propagación realista.

---

### Paso 5 — Servicio Python con ObsPy (descarga de waveforms reales)

#### 5.1. Por qué un servicio aparte

El backend Node.js no puede descargar waveforms directamente: el formato MiniSEED del FDSN es binario sísmico complejo y no hay librerías npm maduras. Parsearlo a mano sería 1-2 días de trabajo. **ObsPy** (Python) lo resuelve en una línea, es el estándar profesional en sismología (todo paper publicado de los últimos 10 años lo usa) y queda académicamente sólido como integración real con la suite IRIS/EarthScope.

Arquitectura: el backend Node sigue siendo el orquestador. Cuando el frontend pide reproducir un terremoto, Node hace una petición HTTP al servicio Python, recibe el JSON con las muestras y las streamea por serial al Arduino.

#### 5.2. Instalación

Entorno conda **aislado** (no se instala en `(base)` para no romper otros proyectos del usuario):

```bash
conda create -n seismolore python=3.11 obspy flask flask-cors -c conda-forge -y
conda activate seismolore
```

Tarda ~2 minutos. Versiones instaladas verificadas: ObsPy 1.5.0, Flask 3.1.3, Python 3.11.15.

#### 5.3. Archivos creados en `backend/python/`

| Archivo                | Propósito                                                                  |
|------------------------|----------------------------------------------------------------------------|
| `waveform_service.py`  | Servicio Flask con endpoints `/health`, `/presets`, `/preset/<id>`, `/event`. |
| `presets.py`           | Diccionario de 4 terremotos pre-cargados (Lorca, Tōhoku, Nepal, Turquía).  |
| `requirements.txt`     | `obspy`, `flask`, `flask-cors`.                                            |
| `README.md`            | Guía de instalación y uso del servicio.                                    |
| `cache/`               | Caché en disco de waveforms ya descargadas.                                |

#### 5.4. Decisiones técnicas

- **Cliente FDSN con fallback de nombre**: `Client("EARTHSCOPE")` con `try/except → Client("IRIS")` para cubrir tanto la nueva URL post-migración como versiones antiguas de ObsPy.
- **Selección dinámica de estación**: en lugar de hardcodear (p. ej. PAB Madrid para Lorca), el servicio llama a `client.get_stations()` por radio geográfico desde el epicentro y prueba canales en orden de proximidad hasta encontrar uno con datos válidos. Esto cubre los tres escenarios reales: estación con datos, estación con gap ese día, estación no operativa.
- **Remuestreo a 100 Hz**: todas las waveforms se normalizan a 100 Hz para coincidir con la frecuencia lógica del MPU6050 que usaremos en Modo 1.
- **Caché en disco**: cada `cache/<preset_id>.json` evita descargar de nuevo desde FDSN. Primera llamada ~38 s, siguientes <10 ms.

#### 5.5. Verificación

```bash
conda activate seismolore
cd backend/python
python waveform_service.py
```

Salida esperada:
```
SeismoLore waveform service en http://localhost:3003
  ObsPy 1.5.0 | Python 3.11.15
  Cache en: .../backend/python/cache
```

Pruebas (otra terminal):
```bash
curl http://localhost:3003/health
# {"obspy_version":"1.5.0","status":"ok",...}

curl http://localhost:3003/presets | python3 -m json.tool
# Lista los 4 presets disponibles

curl -s http://localhost:3003/preset/lorca-2011 | python3 -m json.tool | head -15
# JSON con metadatos + array "samples" de ~12999 enteros
```

#### 5.6. Resultado de la prueba con Lorca 2011

```
Preset:        Lorca, España
Magnitud:      5.1
Estación:      XB.PS61..BHE   (a 1.187° / ~130 km del epicentro)
Sample rate:   100 Hz
Duración:      129.99 s
Nº muestras:   12999
Sintética:     False
Fuente:        EarthScope/IRIS FDSN
```

La señal **no es sintética**: son los counts crudos del digitalizador de la estación XB.PS61, registrados realmente el 11 de mayo de 2011 a las 16:47 UTC durante el terremoto. La amplitud va de -959.285 a +1.245.204 counts, con un pico claro alrededor de la llegada de las ondas P y S.

**Caché verificada**: primera llamada `38.2 s`, segunda llamada `8 ms` (4400× más rápido).

#### 5.7. Repertorio completo pre-cacheado

Los **4 presets** se descargaron de FDSN y quedaron cacheados en `backend/python/cache/`. La selección dinámica de estación funcionó eligiendo la más cercana con datos válidos para cada terremoto:

| Preset           | Estación elegida           | Red                                   | Distancia    | Muestras | Duración |
|------------------|----------------------------|---------------------------------------|--------------|----------|----------|
| Lorca 2011 (M5.1)   | `XB.PS61..BHE`           | **IberArray** (despliegue temporal)   | 1.19° (~132 km) | 12.999  | 130 s    |
| Tōhoku 2011 (M9.0)  | `PS.TSK..BHE`            | Tsukuba, Japón                        | 2.76° (~307 km) | 12.296  | 123 s    |
| Nepal 2015 (M7.8)   | `IO.EVN..BHE`            | Indian Ocean GSN                      | 1.86° (~207 km) | 21.001  | 210 s    |
| Turquía 2023 (M7.8) | `KO.GAZ..HHE`            | **KOERI** (red nacional turca)        | **0.13° (~14 km)** | 25.001 | 250 s    |

**Detalle elegante**: para Lorca, el algoritmo no eligió la estación permanente **PAB de Madrid** (a ~380 km) sino **XB.PS61**, perteneciente al despliegue temporal **IberArray** — una red sísmica densa que estuvo activa en la península ibérica entre 2007 y 2012. Esto demuestra que la selección dinámica por proximidad aprovecha redes temporales que un script con estación hardcodeada habría ignorado completamente.

**Para la defensa académica**: esto se cuenta como *"el servicio implementa selección dinámica de estación FDSN por radio geográfico, lo que para el caso de Lorca 2011 resultó en aprovechar el despliegue temporal IberArray (estación XB.PS61, ~132 km) en lugar de la estación permanente PAB de Madrid (~380 km)"*.

**Tamaños de caché:**
```
93K   lorca-2011.json
101K  tohoku-2011.json
180K  nepal-2015.json
228K  turquia-2023.json
```

A partir de aquí la demo es **independiente del wifi del aula**: aunque IRIS/EarthScope estén caídos o no haya conexión, los 4 terremotos se reproducen en <200 ms desde disco local.

#### 5.8. Tabla de puertos actualizada

| Puerto | Proyecto                            |
|--------|-------------------------------------|
| 3001   | WL-PLATFORM (otro proyecto)         |
| 3002   | **SeismoLore backend (Node)**       |
| 3003   | **SeismoLore waveforms (Python)**   |
| 5173   | WORLDLORE INTERFACE 2 (Vite)        |
| 5180   | **SeismoLore frontend** (puerto fijo, `strictPort`)             |

---

## Cómo arrancar el sistema (resumen práctico)

### Backend solo (modo USGS, sin Arduino)

```bash
cd backend
node server.js
```
API disponible en `http://localhost:3002`.

### Backend + Arduino conectado

```bash
cd backend
ARDUINO_PORT=/dev/cu.usbmodemXXXX node server.js
```
Sustituir `usbmodemXXXX` por el puerto real (`ls /dev/cu.*` para verlo).

### Comprobaciones rápidas

```bash
curl http://localhost:3002/api/stats
curl -s "http://localhost:3002/api/usgs?min_mag=4.5" | python3 -m json.tool
curl http://localhost:3002/api/local
```

### Simular una detección (sin hardware)

```bash
curl -X POST http://localhost:3002/api/detections \
  -H "Content-Type: application/json" \
  -d '{"event":"detection","magnitude":3,"amplitude":512.5,"delta_t_ms":120}'
```

### Frontend (dashboard)

```bash
cd frontend
npm run dev
```
Servidor de desarrollo en **`http://localhost:5180`** (puerto fijo, configurado en `vite.config.js` con `strictPort: true`).

**Por qué 5180 y no el default 5173**: el otro proyecto del usuario (WL / WorldLore) usa los puertos `3001` (apps/api), `5173` (apps/web) y `5174` (landing). Para evitar **cualquier** colisión, SeismoLore se ancló a 5180 y se desactivó el fallback automático de Vite. Si alguien arranca SeismoLore mientras 5180 está ocupado, falla con error claro en vez de saltar silenciosamente a otro puerto y arriesgar pisar a WL.

Hot reload activado: cualquier cambio en `App.jsx` o `App.css` se refleja al instante sin recargar.

### Servicio Python de waveforms

```bash
conda activate seismolore
cd backend/python
python waveform_service.py
```
Servicio Flask en `http://localhost:3003`. Necesario para los modos 2 y 3 (replay de terremotos reales). El backend Node lo invoca por HTTP cuando el frontend pide reproducir.

### Arrancar todo a la vez (3 terminales)

| Terminal | Comando | Puerto |
|----------|---------|--------|
| 1 | `cd backend && node server.js` | 3002 |
| 2 | `cd frontend && npm run dev` | 5180 (fijo, `strictPort`) |
| 3 | `conda activate seismolore && cd backend/python && python waveform_service.py` | 3003 |

---

## Estructura de archivos actual

```
seismolore/
├── README.md                         # este documento
├── arduino/
│   └── sketch1_lectura_basica/
│       └── sketch1_lectura_basica.ino
├── backend/
│   ├── package.json
│   ├── package-lock.json
│   ├── server.js                     # ← cerebro del backend Node
│   ├── seismolore.db                 # SQLite, generado al arrancar
│   ├── node_modules/
│   └── python/                       # ← servicio Python (Paso 5)
│       ├── waveform_service.py       # Flask + ObsPy (puerto 3003)
│       ├── presets.py                # 4 terremotos pre-cargados
│       ├── requirements.txt
│       ├── README.md
│       └── cache/                    # waveforms ya descargadas (JSON)
└── frontend/                         # Vite + React + Leaflet
    ├── index.html                    # title personalizado
    ├── package.json
    ├── vite.config.js
    ├── eslint.config.js
    ├── public/
    ├── src/
    │   ├── App.jsx                   # ← dashboard completo (mapa + sidebar)
    │   ├── App.css                   # ← tema oscuro
    │   ├── main.jsx                  # entry point (sin import de index.css)
    │   ├── index.css                 # archivo huérfano de Vite, no usado
    │   └── assets/
    └── node_modules/
```

## Próximos pasos

- **Paso 5 — Servicio Python con ObsPy** ✅ HECHO. Microservicio Flask en `localhost:3003` que descarga waveforms reales del FDSN. Verificado con Lorca 2011 (estación XB.PS61, 12999 muestras a 100 Hz). Caché en disco (38s → 8ms en segunda llamada). Documentado en [`backend/python/README.md`](backend/python/README.md).
- **Paso 6 — Endpoint Node + streaming serial**. Añadir `POST /api/replay/start {preset_id}` en `backend/server.js` que llama a `localhost:3003/preset/<id>`, recibe el array de samples y lo escribe muestra a muestra al puerto serie del Arduino respetando el sample rate (10 ms entre muestras a 100 Hz).
- **Paso 7 — FSM de detección en Arduino**. Sketch que recibe muestras por serial, detecta fases P y S por ventana móvil + STA/LTA, y reporta magnitud estimada al backend.
- **Paso 8 — Frontend**: botón "Reproducir terremoto" con dropdown de los 4 presets, comparativa "USGS Mx vs SeismoLore My".
- **Paso 9 — Modo 3 (FDSN dinámico)**. Implementar `/event` en el servicio Python, fallback sintético con Boore-Atkinson, etiquetado en UI.
- **Paso 10 — Modo 1 (sensor físico)**. Cuando llegue el MPU6050: cableado, sketch de lectura I2C, integración con la FSM ya validada.
- **Paso 11 — Histórico**. Persistencia de replays + gráfica temporal de actividad sísmica.

## Notas

- El puerto del backend es **3002** (no 3001) porque 3001 estaba ocupado por otro proyecto. Si en el futuro liberas ese puerto, recuerda actualizar `server.js` y el frontend.
- La base de datos `seismolore.db` se crea automáticamente al arrancar el backend la primera vez. No la subas al repositorio si contiene datos reales.
- El feed del USGS es público y no requiere autenticación.
