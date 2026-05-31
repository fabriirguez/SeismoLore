import { useState, useEffect, useCallback, useRef } from 'react';
import { MapContainer, TileLayer, CircleMarker, Popup, Tooltip, useMap } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import './App.css';

const API = 'http://localhost:3002';

const EPI_COLOR = '#06b6d4';   // cian para epicentro de preset y detecciones replay

const magColor = (m) => {
  if (m >= 6) return '#ff3b3b';
  if (m >= 5) return '#ff7a3b';
  if (m >= 4) return '#ffb547';
  if (m >= 3) return '#e8e6e3';
  return '#7a7a7a';
};

const magRadius = (m) => Math.max(4, Math.min(28, m * 3.5));

function App() {
  const [usgs, setUsgs] = useState([]);
  const [local, setLocal] = useState([]);
  const [stats, setStats] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // --- Pieza C: control de modo / replay ---
  const [presets, setPresets] = useState([]);
  const [mode, setMode] = useState('sensor');           // 'sensor' | 'replay'
  const [selectedPreset, setSelectedPreset] = useState('');
  const [replaying, setReplaying] = useState(false);     // hay un replay en curso lanzado por nosotros
  const [replayStatus, setReplayStatus] = useState(null);
  const [replayEvent, setReplayEvent] = useState(null);  // { place } si el replay es un evento USGS (Modo 3); null si es preset
  const [arduino, setArduino] = useState(null);          // /api/arduino/status
  const [toast, setToast] = useState(null);              // { type, msg }
  const mapRef = useRef(null);                           // instancia Leaflet (para cerrar popups)

  const showToast = useCallback((type, msg) => setToast({ type, msg, id: Date.now() }), []);

  // Refresca solo detecciones locales + stats (sin esperar al polling de 30s).
  const refreshLocal = useCallback(async () => {
    try {
      const [l, s] = await Promise.all([
        fetch(`${API}/api/local`).then(r => r.json()),
        fetch(`${API}/api/stats`).then(r => r.json()),
      ]);
      setLocal(l);
      setStats(s);
    } catch { /* ignorar; el polling de 30s reintenta */ }
  }, []);

  // Carga global + polling de 30s (igual que antes).
  useEffect(() => {
    const fetchAll = async () => {
      try {
        const [u, l, s] = await Promise.all([
          fetch(`${API}/api/usgs?min_mag=2.5`).then(r => r.json()),
          fetch(`${API}/api/local`).then(r => r.json()),
          fetch(`${API}/api/stats`).then(r => r.json()),
        ]);
        setUsgs(u);
        setLocal(l);
        setStats(s);
        setError(null);
      } catch {
        setError('No se puede conectar al backend en ' + API);
      } finally {
        setLoading(false);
      }
    };
    fetchAll();
    const id = setInterval(fetchAll, 30000);
    return () => clearInterval(id);
  }, []);

  // Carga de presets (una vez).
  useEffect(() => {
    fetch(`${API}/api/presets`)
      .then(r => r.json())
      .then(list => {
        if (Array.isArray(list)) {
          setPresets(list);
          if (list.length) setSelectedPreset(prev => prev || list[0].id);
        }
      })
      .catch(() => { /* el panel mostrará lista vacía */ });
  }, []);

  // Polling del estado del Arduino cada 5s.
  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const s = await fetch(`${API}/api/arduino/status`).then(r => r.json());
        if (alive) setArduino(s);
      } catch {
        if (alive) setArduino({ connected: false, responding: false, last_message_ago_ms: null });
      }
    };
    poll();
    const id = setInterval(poll, 5000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Polling del progreso del replay cada 1s, solo mientras hay uno en curso.
  useEffect(() => {
    if (!replaying) return;
    let alive = true;
    const poll = async () => {
      try {
        const st = await fetch(`${API}/api/replay/status`).then(r => r.json());
        if (!alive) return;
        setReplayStatus(st);
        if (!st.replay_in_progress) {
          setReplaying(false);
          setReplayEvent(null);
          showToast('success', 'Replay completado');
          refreshLocal();   // refresco inmediato del listado
        }
      } catch { /* reintenta en el próximo tick */ }
    };
    poll();
    const id = setInterval(poll, 1000);
    return () => { alive = false; clearInterval(id); };
  }, [replaying, showToast, refreshLocal]);

  // Auto-dismiss del toast.
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(id);
  }, [toast]);

  const handleReplay = async () => {
    if (!selectedPreset || replaying) return;
    try {
      const res = await fetch(`${API}/api/replay/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preset_id: selectedPreset }),
      });
      if (res.status === 503) {
        showToast('error', 'Arduino no disponible. Verifica conexión USB.');
        return;
      }
      if (res.status === 409) {
        showToast('warning', 'Ya hay un replay en curso, espera a que termine.');
        return;
      }
      if (!res.ok) {
        showToast('error', 'No se pudo iniciar el replay.');
        return;
      }
      const data = await res.json();
      setReplayEvent(null);   // es un preset, no un evento USGS
      setReplayStatus({ replay_in_progress: true, preset_id: data.preset_id, samples_sent: 0, total_samples: data.total_samples });
      setReplaying(true);
    } catch {
      showToast('error', 'No se puede conectar al backend.');
    }
  };

  // Modo 3: reproducir un terremoto USGS arbitrario (desde el popup del mapa).
  const handleReplayEvent = async (eq) => {
    if (replaying) {
      showToast('warning', 'Ya hay un replay en curso, espera a que termine.');
      return;
    }
    showToast('info', 'Obteniendo onda del terremoto…');
    try {
      const res = await fetch(`${API}/api/replay/start_event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usgs_id: eq.id }),
      });
      if (res.status === 409) {
        showToast('warning', 'Ya hay un replay en curso, espera a que termine.');
        return;
      }
      if (res.status === 404) {
        showToast('error', 'Terremoto no encontrado en el catálogo USGS.');
        return;
      }
      if (res.status === 503) {
        const body = await res.json().catch(() => ({}));
        let msg = 'Arduino no disponible. Verifica conexión USB.';
        if (body.error === 'no_station_data') {
          msg = 'Sin datos de estación para este terremoto. Prueba con otro.';
        } else if (body.error === 'waveform_not_available_yet') {
          msg = `Onda aún no disponible (terremoto muy reciente). Reintenta en ~${body.retry_after_minutes || 10} min.`;
        }
        showToast('error', msg);
        return;
      }
      if (!res.ok) {
        showToast('error', 'No se pudo iniciar el replay de este terremoto.');
        return;
      }
      const data = await res.json();
      setReplayEvent({ place: data.place || eq.place || 'evento USGS' });
      setReplayStatus({ replay_in_progress: true, preset_id: data.usgs_id, samples_sent: 0, total_samples: data.total_samples });
      setReplaying(true);
      if (mapRef.current) mapRef.current.closePopup();
    } catch {
      showToast('error', 'No se puede conectar al backend.');
    }
  };

  const selectedPresetObj = presets.find(p => p.id === selectedPreset) || null;
  const epicenter = (mode === 'replay' && selectedPresetObj) ? selectedPresetObj.epicenter : null;

  return (
    <div className="app">
      <header className="header">
        <div className="header-brand">
          <GlobeMark />
          <div className="header-title">
            <h1>SeismoLore</h1>
            <p>Sismógrafo ciudadano · Validación contra catálogo USGS · UCJC 2025–2026</p>
          </div>
        </div>
        <div className="header-stats">
          <Stat label="USGS · 24h" value={stats.usgs_events ?? '—'} />
          <Stat label="Locales" value={stats.local_detections ?? '—'} />
          <Stat label="Correlacionadas" value={stats.correlated ?? '—'} highlight />
        </div>
      </header>

      {error && <div className="error-banner">{error}</div>}
      {toast && <div className={`toast toast-${toast.type}`}>{toast.msg}</div>}

      <div className="main">
        <div className="map-wrap">
          {!loading && (
            <MapContainer
              ref={mapRef}
              center={[20, 0]}
              zoom={2}
              minZoom={2}
              worldCopyJump={true}
              zoomControl={false}
              style={{ height: '100%', width: '100%', background: '#000' }}
            >
              <TileLayer
                url="https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}{r}.png"
                attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/attributions">CARTO</a>'
                subdomains="abcd"
                maxZoom={19}
              />
              <MapController epicenter={epicenter} />
              {usgs.map(eq => (
                <CircleMarker
                  key={eq.id}
                  center={[eq.latitude, eq.longitude]}
                  radius={magRadius(eq.magnitude)}
                  pathOptions={{
                    color: magColor(eq.magnitude),
                    fillColor: magColor(eq.magnitude),
                    fillOpacity: 0.35,
                    weight: 1,
                  }}
                >
                  <Popup>
                    <div className="popup">
                      <div className="popup-mag" style={{ color: magColor(eq.magnitude) }}>
                        M {eq.magnitude.toFixed(1)}
                      </div>
                      <div className="popup-place">{eq.place}</div>
                      <div className="popup-meta">
                        Profundidad: {eq.depth.toFixed(1)} km<br />
                        {new Date(eq.timestamp).toLocaleString('es-ES')}
                      </div>
                      <a href={eq.url} target="_blank" rel="noreferrer" className="popup-link">
                        Ver en USGS →
                      </a>
                      <button
                        className="popup-replay-btn"
                        onClick={() => handleReplayEvent(eq)}
                        disabled={replaying}
                      >
                        ▶ Reproducir este terremoto
                      </button>
                    </div>
                  </Popup>
                </CircleMarker>
              ))}

              {epicenter && (
                <CircleMarker
                  center={[epicenter.lat, epicenter.lon]}
                  radius={20}
                  pathOptions={{
                    color: '#ffffff',
                    weight: 3,
                    fillColor: EPI_COLOR,
                    fillOpacity: 0.45,
                    className: 'epicenter-marker',
                  }}
                >
                  <Tooltip direction="top" offset={[0, -8]}>
                    <strong>{selectedPresetObj.name}</strong> ({selectedPresetObj.date}) — M{selectedPresetObj.magnitude}
                    {selectedPresetObj.source ? ` (${selectedPresetObj.source})` : ''}
                  </Tooltip>
                </CircleMarker>
              )}
            </MapContainer>
          )}
          <Legend />
        </div>

        <aside className="sidebar">
          <ControlPanel
            mode={mode}
            setMode={setMode}
            presets={presets}
            selectedPreset={selectedPreset}
            setSelectedPreset={setSelectedPreset}
            replaying={replaying}
            replayStatus={replayStatus}
            replayEvent={replayEvent}
            onReplay={handleReplay}
            arduino={arduino}
          />

          <div className="sidebar-head">
            <h2>Detecciones locales</h2>
            <span className="live-dot" aria-hidden="true" />
          </div>
          {local.length === 0 ? (
            <div className="empty">
              <p>Sin detecciones aún.</p>
              <p className="empty-hint">Cuando el Arduino registre un evento, aparecerá aquí con su correlación contra USGS.</p>
            </div>
          ) : (
            local.map(d => {
              const isReplay = d.mode === 'replay';
              // Un replay cuyo preset NO está en la lista de presets es un evento USGS (Modo 3).
              const isUsgsEvent = isReplay && d.preset && !presets.some(p => p.id === d.preset);
              return (
                <div
                  key={d.id}
                  className={`detection-card ${isReplay ? 'detection-replay' : ''}`}
                  style={{ borderLeftColor: isReplay ? EPI_COLOR : magColor(d.magnitude) }}
                >
                  <div className="detection-head">
                    <strong>M {d.magnitude}</strong>
                    <small>{new Date(d.timestamp).toLocaleTimeString('es-ES')}</small>
                  </div>
                  {isReplay && (
                    <div className="detection-chip">
                      {isUsgsEvent ? `USGS · ${d.preset}` : `REPLAY · ${d.preset || '—'}`}
                    </div>
                  )}
                  <div className="detection-meta">
                    Amplitud: {d.amplitude.toFixed(2)} m/s² · ΔT: {d.delta_t_ms} ms
                  </div>
                  {d.correlated_with ? (
                    <div className="detection-correlation correlated">
                      ✓ {d.correlated_with}
                    </div>
                  ) : (
                    <div className="detection-correlation uncorrelated">
                      Sin correlación con USGS — origen probablemente local
                    </div>
                  )}
                </div>
              );
            })
          )}
        </aside>
      </div>
    </div>
  );
}

// Controla la cámara del mapa: vuela al epicentro del preset o vuelve al global.
function MapController({ epicenter }) {
  const map = useMap();
  useEffect(() => {
    if (epicenter) {
      map.flyTo([epicenter.lat, epicenter.lon], 6, { duration: 1.2 });
    } else {
      map.flyTo([20, 0], 2, { duration: 1.2 });
    }
  }, [epicenter, map]);
  return null;
}

function ControlPanel({ mode, setMode, presets, selectedPreset, setSelectedPreset, replaying, replayStatus, replayEvent, onReplay, arduino }) {
  const total = replayStatus?.total_samples || 0;
  const sent = replayStatus?.samples_sent || 0;
  const pct = total ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  const presetName = presets.find(p => p.id === replayStatus?.preset_id)?.name || replayStatus?.preset_id || '';
  // Etiqueta de la barra: evento USGS (Modo 3) o preset histórico (Modo 2).
  const replayLabel = replayEvent ? `Terremoto USGS: ${replayEvent.place}` : presetName;

  return (
    <div className="control-panel">
      <div className="control-title">Modo de operación</div>

      <label className="mode-option">
        <input
          type="radio"
          name="mode"
          checked={mode === 'sensor'}
          onChange={() => setMode('sensor')}
        />
        <span>Sensor en vivo</span>
      </label>
      <label className="mode-option">
        <input
          type="radio"
          name="mode"
          checked={mode === 'replay'}
          onChange={() => setMode('replay')}
        />
        <span>Reproducir terremoto histórico</span>
      </label>

      {mode === 'replay' && (
        <div className="replay-controls">
          <label className="replay-label">Preset:</label>
          <select
            className="preset-select"
            value={selectedPreset}
            onChange={e => setSelectedPreset(e.target.value)}
            disabled={replaying}
          >
            {presets.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} (M{p.magnitude})
              </option>
            ))}
          </select>

          <button className="replay-btn" onClick={onReplay} disabled={replaying || !selectedPreset}>
            {replaying ? 'Reproduciendo…' : '▶ Reproducir'}
          </button>
        </div>
      )}

      {/* Barra de progreso: visible en cualquier replay activo (preset O evento USGS),
          incluso si el radio está en "Sensor" porque se lanzó desde el mapa. */}
      {replaying && (
        <div className="progress-wrap">
          <div className="progress-bar">
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <div className="progress-text">
            {replayLabel} · {sent}/{total} ({pct}%)
          </div>
        </div>
      )}

      <ArduinoIndicator arduino={arduino} />
    </div>
  );
}

function ArduinoIndicator({ arduino }) {
  let cls = 'arduino-unknown';
  let label = 'Arduino: comprobando…';
  if (arduino) {
    if (!arduino.connected) {
      cls = 'arduino-off';
      label = 'Arduino desconectado';
    } else if (arduino.responding) {
      cls = 'arduino-on';
      label = 'Arduino conectado';
    } else {
      cls = 'arduino-idle';
      const s = arduino.last_message_ago_ms != null ? Math.round(arduino.last_message_ago_ms / 1000) : '?';
      label = `Arduino inactivo (sin mensajes hace ${s}s)`;
    }
  }
  return (
    <div className="arduino-status">
      <span className={`arduino-dot ${cls}`} />
      <span className="arduino-label">{label}</span>
    </div>
  );
}

function Stat({ label, value, highlight }) {
  return (
    <div className={`stat ${highlight ? 'stat-highlight' : ''}`}>
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

function Legend() {
  return (
    <div className="legend">
      <div className="legend-title">Magnitud</div>
      {[
        { range: '6.0+', color: '#ff3b3b' },
        { range: '5.0–5.9', color: '#ff7a3b' },
        { range: '4.0–4.9', color: '#ffb547' },
        { range: '3.0–3.9', color: '#e8e6e3' },
        { range: '< 3.0', color: '#7a7a7a' },
      ].map(item => (
        <div key={item.range} className="legend-item">
          <div className="legend-dot" style={{ background: item.color }}></div>
          <span>{item.range}</span>
        </div>
      ))}
    </div>
  );
}

function GlobeMark() {
  return (
    <span className="globe-mark-wrap" aria-hidden="false">
      <img
        src="/logo-worldlore.png"
        alt="SeismoLore"
        className="globe-mark"
      />
    </span>
  );
}

export default App;
