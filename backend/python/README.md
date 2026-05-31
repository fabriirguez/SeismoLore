# SeismoLore — Servicio de waveforms (Python)

Microservicio Flask que descarga formas de onda sísmicas reales desde el
FDSN (EarthScope/IRIS) usando ObsPy y las devuelve como JSON. El backend
Node.js (puerto 3002) lo consume cuando el frontend pide reproducir un
terremoto histórico al Arduino.

## Instalación

Entorno conda **aislado** (no se instala en `(base)` para no romper otros proyectos):

```bash
conda create -n seismolore python=3.11 obspy flask flask-cors -c conda-forge -y
```

Alternativa con pip (más lento, requiere compilar deps científicas):

```bash
pip install -r requirements.txt
```

## Arrancar

```bash
conda activate seismolore
cd backend/python
python waveform_service.py
```

Salida esperada:

```
SeismoLore waveform service en http://localhost:3003
  ObsPy 1.5.0 | Python 3.11.x
  Cache en: .../backend/python/cache
```

## Endpoints

| Ruta                   | Descripción                                                    |
|------------------------|----------------------------------------------------------------|
| `GET /health`          | Comprobación de vida + versión ObsPy.                           |
| `GET /presets`         | Lista de terremotos pre-cargados disponibles.                   |
| `GET /preset/<id>`     | Descarga la waveform completa del preset (con caché en disco).  |
| `GET /event?id=<usgs>` | (Modo 3, pendiente Paso 4) waveform dinámica desde FDSN.        |

## Pruebas rápidas

```bash
curl http://localhost:3003/health
curl http://localhost:3003/presets | python -m json.tool
curl http://localhost:3003/preset/lorca-2011 | python -m json.tool | head -20
```

La primera llamada a `/preset/<id>` tarda 5-30 s (descarga real desde
FDSN). Las siguientes son <100 ms gracias al caché en `cache/<id>.json`.

Para invalidar el caché de un preset:

```bash
rm cache/lorca-2011.json
```

## Notas técnicas

- **Selección de estación dinámica**: en lugar de hardcodear estaciones
  (que pueden no haber registrado el evento), se hace `get_stations()`
  por radio geográfico y se prueban en orden de proximidad hasta que una
  devuelve datos válidos.
- **Cliente FDSN**: usa `Client("EARTHSCOPE")` (nombre nuevo tras la
  migración de IRIS) con fallback a `Client("IRIS")` para versiones de
  ObsPy más antiguas.
- **Remuestreo a 100 Hz**: todas las waveforms se normalizan a 100 Hz
  para coincidir con la frecuencia lógica de muestreo del MPU6050 que
  usaremos en el Modo 1 (sensor físico).
- **Conversión a int**: el array `samples` viene en counts crudos del
  digitalizador (no en m/s²). La calibración a magnitud la hace el
  Arduino o el frontend.
