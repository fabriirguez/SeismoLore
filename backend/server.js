// ========================================================
// SeismoLore - Backend
// Recibe detecciones del Arduino, consulta USGS, expone API
// ========================================================

const express = require('express');
const Database = require('better-sqlite3');
const cors = require('cors');
const fetch = require('node-fetch');
const { SerialPort } = require('serialport');
const { ReadlineParser } = require('@serialport/parser-readline');

const app = express();
app.use(cors());
app.use(express.json());

// ========== BASE DE DATOS ==========
const db = new Database('seismolore.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS local_detections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp INTEGER NOT NULL,
    magnitude INTEGER,
    amplitude REAL,
    delta_t_ms INTEGER,
    correlated_with TEXT
  );
  CREATE TABLE IF NOT EXISTS usgs_events (
    id TEXT PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    magnitude REAL,
    place TEXT,
    latitude REAL,
    longitude REAL,
    depth REAL,
    url TEXT
  );
`);

// Migración: añade columnas mode/preset si la BD viene de una versión anterior.
// Distingue detecciones de sensor real ("sensor") de reproducciones ("replay").
function ensureColumn(table, col, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    console.log(`Migración: añadida columna ${table}.${col}`);
  }
}
ensureColumn('local_detections', 'mode', 'TEXT');
ensureColumn('local_detections', 'preset', 'TEXT');

// ========== INGESTA DESDE ARDUINO POR SERIAL ==========
const ARDUINO_PORT = process.env.ARDUINO_PORT || null;

// Puerto serie a nivel de módulo para que los endpoints de replay puedan
// escribir en él. null = Arduino no conectado.
let arduinoPort = null;
// false hasta recibir la primera línea del Arduino (= ya está en loop()). Evita
// lanzar replays mientras el sketch aún calibra tras el auto-reset de apertura.
let arduinoReady = false;
// Timestamp (ms) de la última línea recibida del Arduino. Para /api/arduino/status.
let lastArduinoMessageTs = 0;
let reabriendoPuerto = false;   // evita reaperturas solapadas (watchdog)

// Abre (o reabre) el puerto serie del Arduino y engancha el parser.
function openArduino() {
  try {
    arduinoPort = new SerialPort({ path: ARDUINO_PORT, baudRate: 115200 });
    const parser = arduinoPort.pipe(new ReadlineParser({ delimiter: '\n' }));

    parser.on('data', (line) => {
      // La primera línea recibida (boot o "Modulo:") significa que el Arduino ya
      // salió de setup()/calibración y está en loop() leyendo serial.
      if (!arduinoReady) { arduinoReady = true; console.log('Arduino listo (en loop)'); }
      lastArduinoMessageTs = Date.now();  // cualquier línea cuenta como "vivo"
      line = line.trim();
      if (line === 'PONG') { console.log('Arduino: PONG'); return; }
      if (!line.startsWith('{')) return;  // ignora stream "Modulo:..." y otros

      let data;
      try {
        data = JSON.parse(line);
      } catch (e) {
        console.warn('JSON del Arduino no parseable:', line);
        return;
      }
      try {
        if (data.event === 'detection') {
          const result = saveLocalDetection(data);
          console.log('Deteccion local:', data, 'correlacion:', result.correlated_with);
        }
      } catch (e) {
        console.error('Error guardando detección:', e.message, '| linea:', line);
      }
    });

    arduinoPort.on('error', (err) => {
      console.error('Error puerto serie:', err.message);
      abortReplay('error de puerto serie');
    });
    arduinoPort.on('close', () => {
      arduinoReady = false;
      abortReplay('puerto serie cerrado');
    });
    console.log('Escuchando Arduino en', ARDUINO_PORT);
  } catch (e) {
    arduinoPort = null;
    console.warn('Puerto serie no disponible. Funcionando solo con USGS.');
  }
}

// Reset automático del Arduino: cierra y reabre el puerto, lo que toggla DTR y
// reinicia la placa (igual que reiniciar el backend a mano, pero sin intervención).
function reopenArduino(motivo) {
  if (reabriendoPuerto || !ARDUINO_PORT) return;
  reabriendoPuerto = true;
  arduinoReady = false;
  console.warn(`Watchdog: ${motivo} -> reseteando Arduino (reabriendo puerto)`);
  abortReplay('reset automático del puerto');
  try { if (arduinoPort && arduinoPort.isOpen) arduinoPort.close(); } catch (e) { /* ignore */ }
  setTimeout(() => {
    openArduino();
    lastArduinoMessageTs = 0;     // espera la primera línea del reboot
    reabriendoPuerto = false;
  }, 1500);
}

if (ARDUINO_PORT) {
  openArduino();

  // Watchdog de auto-recuperación: en modo SENSOR el Arduino emite "Modulo:" a
  // 100 Hz sin parar. Si lleva >6 s mudo FUERA de un replay (donde sí es mudo),
  // está colgado (p.ej. brownout o I2C atascado) -> lo reseteamos solo. Así, pase
  // lo que pase, en ~8 s vuelve a responder sin que nadie toque nada.
  setInterval(() => {
    if (!arduinoPort || reabriendoPuerto) return;
    if (replayState.in_progress) return;          // en replay está mudo legítimamente
    if (!arduinoReady || !lastArduinoMessageTs) return;
    const mudoMs = Date.now() - lastArduinoMessageTs;
    if (mudoMs > 6000) reopenArduino(`Arduino mudo ${Math.round(mudoMs / 1000)}s`);
  }, 2000);
} else {
  console.log('ARDUINO_PORT no definido. Solo modo USGS activo.');
  console.log('Para activar lectura del Arduino:');
  console.log('  ARDUINO_PORT=/dev/cu.usbmodemXXXX node server.js');
}

// Escribe una línea en el Arduino de forma robusta. Devuelve false si no hay
// puerto abierto; los errores de E/S se capturan en el callback y abortan el replay.
function writeArduino(str) {
  if (!arduinoPort || !arduinoPort.isOpen) return false;
  arduinoPort.write(str, (err) => {
    if (err) {
      console.error('Error escribiendo al Arduino:', err.message);
      abortReplay('fallo de escritura serial');
    }
  });
  return true;
}

// Tambien aceptamos POST HTTP (por si el Arduino se comunica por red)
app.post('/api/detections', (req, res) => {
  const result = saveLocalDetection(req.body);
  res.json({ ok: true, id: result.id, correlated_with: result.correlated_with });
});

function saveLocalDetection(data) {
  const ts = Date.now();
  const window = 30 * 60 * 1000;  // 30 minutos en ms

  const correlated = db.prepare(`
    SELECT id, place, magnitude FROM usgs_events
    WHERE ABS(timestamp - ?) < ?
    ORDER BY ABS(timestamp - ?) ASC
    LIMIT 1
  `).get(ts, window, ts);

  const correlation = correlated
    ? `USGS:${correlated.id} (M${correlated.magnitude} ${correlated.place})`
    : null;

  const mode = data.mode || 'sensor';        // por defecto, detección física
  const preset = data.preset || null;        // solo presente en mode:"replay"

  const result = db.prepare(`
    INSERT INTO local_detections (timestamp, magnitude, amplitude, delta_t_ms, correlated_with, mode, preset)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(ts, data.magnitude, data.amplitude, data.delta_t_ms, correlation, mode, preset);

  return { id: result.lastInsertRowid, correlated_with: correlation };
}

// ========== MODO REPLAY (streaming de waveforms al Arduino) ==========
const PY_BASE = 'http://localhost:3003';
const REPLAY_RATE_HZ = 100;        // tasa lógica de la waveform (solo para duration_s)
// Periodo de envío al Arduino. Holgura sobre los 10 ms teóricos: a 10 ms exactos
// el buffer RX de 64 B del Arduino se desborda en waveforms largas (p.ej. Nepal,
// 21.000 muestras), se pierden muestras y la FSM no cierra/emite. El reloj de la
// FSM avanza POR Nº DE MUESTRA, no por tiempo real, así que enviar más lento NO
// altera la temporización percibida del evento; solo evita pérdidas. 12 ms da
// ~20 % de margen (validado: a ese ritmo Nepal detecta correctamente).
const REPLAY_PERIOD_MS = 12;

// Las muestras de Python son CUENTAS CRUDAS del sismómetro (int32, un solo canal,
// con media cero), NO aceleración en m/s². La FSM del Arduino usa umbrales de
// 0.5 / 2.0 m/s², así que el backend rectifica (abs = módulo >= 0) y normaliza:
// el pico de cada waveform se mapea a (magnitud_real * GAIN) m/s². Así el ruido
// queda muy por debajo del umbral P y la magnitud relativa entre presets se conserva.
const REPLAY_TARGET_GAIN = 2.2;
const REPLAY_TARGET_FALLBACK = 12.0;   // si el preset no trae magnitud

const replayState = {
  in_progress: false,
  preset_id: null,
  samples_sent: 0,
  total_samples: null,
  timer: null,
};

// Cancela el replay en curso de forma segura (errores de serie, desconexión...).
function abortReplay(reason) {
  if (replayState.timer) {
    clearInterval(replayState.timer);
    replayState.timer = null;
  }
  if (replayState.in_progress) {
    replayState.in_progress = false;
    console.error(`Replay ${replayState.preset_id} abortado: ${reason}`);
  }
}

// Streaming no bloqueante a 100 Hz mediante setInterval.
function streamReplay(presetId, samples, targetPeak) {
  const maxAbs = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  const scale = targetPeak / maxAbs;

  if (!writeArduino(`REPLAY_START:${presetId}:${samples.length}\n`)) {
    abortReplay('no se pudo iniciar (puerto cerrado)');
    return;
  }

  let i = 0;
  replayState.samples_sent = 0;
  replayState.timer = setInterval(() => {
    if (!arduinoPort || !arduinoPort.isOpen) { abortReplay('puerto cerrado'); return; }
    if (i >= samples.length) {
      clearInterval(replayState.timer);
      replayState.timer = null;
      // Pausa para que el Arduino drene su buffer RX (64 B) antes del REPLAY_END,
      // y lo reenviamos por si una copia se pierde. Sin esto, en eventos donde el
      // timeout de 90 s no llega a dispararse (onda S tardía + traza corta), un
      // REPLAY_END perdido dejaba la FSM atascada en ONDA_S sin emitir detección.
      setTimeout(() => {
        writeArduino('REPLAY_END\n');
        setTimeout(() => writeArduino('REPLAY_END\n'), 200);
        replayState.in_progress = false;
        console.log(`Replay ${presetId} finalizado (${samples.length} muestras)`);
      }, 400);
      return;
    }
    const val = Math.abs(samples[i]) * scale;   // rectifica + normaliza
    writeArduino(`SAMPLE:${val.toFixed(3)}\n`);
    replayState.samples_sent = ++i;
  }, REPLAY_PERIOD_MS);
}

// POST /api/replay/start   body: {"preset_id":"lorca-2011"}
app.post('/api/replay/start', async (req, res) => {
  const presetId = req.body && req.body.preset_id;
  if (!presetId) return res.status(400).json({ error: 'missing_preset_id' });
  if (!arduinoPort || !arduinoPort.isOpen) {
    return res.status(503).json({ error: 'arduino_not_connected' });
  }
  if (!arduinoReady) {
    // El Arduino aún está arrancando/calibrando: si enviáramos ahora, perdería
    // el REPLAY_START. El frontend puede reintentar en 1-2 s.
    return res.status(503).json({ error: 'arduino_initializing' });
  }
  if (replayState.in_progress) {
    return res.status(409).json({ error: 'replay_in_progress' });
  }

  // Reserva atómica del estado (el handler síncrono no se interrumpe).
  replayState.in_progress = true;
  replayState.preset_id = presetId;
  replayState.samples_sent = 0;
  replayState.total_samples = null;

  let data;
  try {
    const r = await fetch(`${PY_BASE}/preset/${encodeURIComponent(presetId)}`);
    if (r.status === 404) {
      replayState.in_progress = false;
      return res.status(404).json({ error: 'unknown_preset' });
    }
    if (!r.ok) {
      replayState.in_progress = false;
      return res.status(502).json({ error: 'waveform_service_error', status: r.status });
    }
    data = await r.json();
  } catch (e) {
    replayState.in_progress = false;
    return res.status(502).json({ error: 'waveform_service_unreachable', message: e.message });
  }

  const samples = Array.isArray(data.samples) ? data.samples : [];
  if (samples.length === 0) {
    replayState.in_progress = false;
    return res.status(502).json({ error: 'empty_waveform' });
  }

  replayState.total_samples = samples.length;
  const targetPeak = Number(data.magnitude) > 0
    ? Number(data.magnitude) * REPLAY_TARGET_GAIN
    : REPLAY_TARGET_FALLBACK;
  const durationS = data.duration_s != null
    ? data.duration_s
    : Math.round((samples.length / REPLAY_RATE_HZ) * 100) / 100;

  // Responde ya; el streaming continúa en background.
  res.json({
    ok: true,
    preset_id: presetId,
    total_samples: samples.length,
    duration_s: durationS,
  });

  console.log(`Replay ${presetId}: ${samples.length} muestras, pico -> ${targetPeak.toFixed(1)} m/s²`);
  streamReplay(presetId, samples, targetPeak);
});

// POST /api/replay/start_event   body: {"usgs_id":"us6000sst4"}   (Modo 3)
// Idéntico a /start pero pidiendo /event a Python en vez de /preset. Reutiliza
// el mismo replayState y la misma máquina streamReplay (el frontend no cambia su
// lógica de polling). La etiqueta enviada al Arduino es el usgs_id (sin ':',
// porque el sketch separa "REPLAY_START:<label>:<n>" por el primer ':').
app.post('/api/replay/start_event', async (req, res) => {
  const usgsId = req.body && req.body.usgs_id;
  if (!usgsId) return res.status(400).json({ error: 'missing_usgs_id' });
  if (!arduinoPort || !arduinoPort.isOpen) {
    return res.status(503).json({ error: 'arduino_not_connected' });
  }
  if (!arduinoReady) {
    return res.status(503).json({ error: 'arduino_initializing' });
  }
  if (replayState.in_progress) {
    return res.status(409).json({ error: 'replay_in_progress' });
  }

  replayState.in_progress = true;
  replayState.preset_id = usgsId;
  replayState.samples_sent = 0;
  replayState.total_samples = null;

  let data;
  try {
    const r = await fetch(`${PY_BASE}/event?id=${encodeURIComponent(usgsId)}`);
    if (r.status === 404) {
      replayState.in_progress = false;
      return res.status(404).json({ error: 'event_not_found' });
    }
    if (r.status === 503) {
      // Pasa el error específico de Python: no_station_data | waveform_not_available_yet
      replayState.in_progress = false;
      const body = await r.json().catch(() => ({ error: 'waveform_unavailable' }));
      return res.status(503).json(body);
    }
    if (!r.ok) {
      replayState.in_progress = false;
      return res.status(502).json({ error: 'waveform_service_error', status: r.status });
    }
    data = await r.json();
  } catch (e) {
    replayState.in_progress = false;
    return res.status(502).json({ error: 'waveform_service_unreachable', message: e.message });
  }

  const samples = Array.isArray(data.samples) ? data.samples : [];
  if (samples.length === 0) {
    replayState.in_progress = false;
    return res.status(502).json({ error: 'empty_waveform' });
  }

  replayState.total_samples = samples.length;
  const targetPeak = Number(data.magnitude) > 0
    ? Number(data.magnitude) * REPLAY_TARGET_GAIN
    : REPLAY_TARGET_FALLBACK;
  const durationS = data.duration_s != null
    ? data.duration_s
    : Math.round((samples.length / REPLAY_RATE_HZ) * 100) / 100;

  res.json({
    ok: true,
    usgs_id: usgsId,
    place: data.place || data.name || '',
    magnitude: data.magnitude,
    total_samples: samples.length,
    duration_s: durationS,
  });

  console.log(`Replay USGS ${usgsId} (${data.place || ''}): ${samples.length} muestras, pico -> ${targetPeak.toFixed(1)} m/s²`);
  streamReplay(usgsId, samples, targetPeak);
});

// GET /api/replay/status
app.get('/api/replay/status', (req, res) => {
  res.json({
    replay_in_progress: replayState.in_progress,
    preset_id: replayState.preset_id,
    samples_sent: replayState.samples_sent,
    total_samples: replayState.total_samples,
  });
});

// GET /api/arduino/status   (¿está conectado y respondiendo el Arduino?)
app.get('/api/arduino/status', (req, res) => {
  const connected = !!(arduinoPort && arduinoPort.isOpen);
  const ago = lastArduinoMessageTs ? (Date.now() - lastArduinoMessageTs) : null;
  const recent = ago !== null && ago < 30000;
  // Durante un replay el Arduino está MUDO (solo emite al detectar, al final),
  // así que "recent" caería a false. Pero el replay en curso es prueba de vida:
  // si el cable se hubiera caído, abortReplay() ya lo habría parado. Así el
  // indicador se mantiene verde durante todo el replay.
  const responding = connected && (recent || replayState.in_progress);
  res.json({
    connected,
    responding,
    last_message_ago_ms: ago,
  });
});

// GET /api/presets   (proxy al servicio Python de waveforms)
app.get('/api/presets', async (req, res) => {
  try {
    const r = await fetch(`${PY_BASE}/presets`);
    if (!r.ok) return res.status(502).json({ error: 'waveform_service_error', status: r.status });
    res.json(await r.json());
  } catch (e) {
    res.status(502).json({ error: 'waveform_service_unreachable', message: e.message });
  }
});

// ========== INGESTA DESDE USGS ==========
const USGS_URL = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson';

async function fetchUSGS() {
  try {
    const res = await fetch(USGS_URL);
    const data = await res.json();
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO usgs_events
      (id, timestamp, magnitude, place, latitude, longitude, depth, url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let count = 0;
    for (const f of data.features) {
      const [lng, lat, depth] = f.geometry.coordinates;
      stmt.run(f.id, f.properties.time, f.properties.mag, f.properties.place,
               lat, lng, depth, f.properties.url);
      count++;
    }
    console.log(`USGS: ${count} eventos sincronizados (${new Date().toLocaleTimeString('es-ES')})`);
  } catch (e) {
    console.error('Error consultando USGS:', e.message);
  }
}

fetchUSGS();
setInterval(fetchUSGS, 60 * 1000);  // cada minuto

// ========== API REST ==========
app.get('/api/local', (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM local_detections ORDER BY timestamp DESC LIMIT 100
  `).all();
  res.json(rows);
});

app.get('/api/usgs', (req, res) => {
  const minMag = parseFloat(req.query.min_mag) || 0;
  const rows = db.prepare(`
    SELECT * FROM usgs_events WHERE magnitude >= ? ORDER BY timestamp DESC LIMIT 200
  `).all(minMag);
  res.json(rows);
});

app.get('/api/stats', (req, res) => {
  const local = db.prepare('SELECT COUNT(*) as c FROM local_detections').get();
  const usgs = db.prepare('SELECT COUNT(*) as c FROM usgs_events').get();
  const correlated = db.prepare('SELECT COUNT(*) as c FROM local_detections WHERE correlated_with IS NOT NULL').get();
  res.json({
    local_detections: local.c,
    usgs_events: usgs.c,
    correlated: correlated.c,
    last_update: new Date().toISOString()
  });
});

app.listen(3002, () => console.log('SeismoLore backend en http://localhost:3002'));
