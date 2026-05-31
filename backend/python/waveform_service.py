"""
SeismoLore — Servicio de waveforms sísmicas
============================================
Microservicio Flask que descarga formas de onda reales desde el FDSN
(EarthScope/IRIS) usando ObsPy y las devuelve como JSON listo para
streaming serial al Arduino.

Endpoints:
    GET /health                    → comprobación de vida + versión ObsPy
    GET /presets                   → lista de terremotos pre-cargados
    GET /preset/<preset_id>        → descarga la waveform de un preset
    GET /event?id=<usgs_id>        → (stub, Paso 4) waveform de evento USGS arbitrario

El servicio escucha en localhost:3003. El backend Node.js de SeismoLore
(puerto 3002) le hace peticiones HTTP cuando el frontend pide reproducir
un terremoto.
"""

import json
import math
import os
import sys
import traceback
import urllib.request
import urllib.error
import urllib.parse
from pathlib import Path

from flask import Flask, jsonify, request
from flask_cors import CORS

import obspy
from obspy import UTCDateTime
from obspy.clients.fdsn import Client
from obspy.clients.fdsn.header import FDSNException

from presets import PRESETS, list_presets

CACHE_DIR = Path(__file__).parent / "cache"
CACHE_DIR.mkdir(exist_ok=True)
# Caché separada para waveforms de eventos USGS arbitrarios (Modo 3).
EVENTS_CACHE_DIR = CACHE_DIR / "events"
EVENTS_CACHE_DIR.mkdir(exist_ok=True)

# Sample rate al que remuestreamos todas las waveforms — coincide con el
# muestreo lógico del MPU6050 que usaremos en Modo 1.
TARGET_SAMPLE_RATE_HZ = 100

app = Flask(__name__)
CORS(app)


def make_fdsn_client():
    """Cliente FDSN con fallback de nombre tras la migración IRIS → EarthScope."""
    try:
        return Client("EARTHSCOPE")
    except (ValueError, KeyError):
        return Client("IRIS")


def _haversine_deg(lat1, lon1, lat2, lon2):
    """Distancia angular aproximada entre dos puntos en grados."""
    rlat1, rlat2 = math.radians(lat1), math.radians(lat2)
    dlat = rlat2 - rlat1
    dlon = math.radians(lon2 - lon1)
    a = math.sin(dlat / 2) ** 2 + math.cos(rlat1) * math.cos(rlat2) * math.sin(dlon / 2) ** 2
    return math.degrees(2 * math.asin(math.sqrt(a)))


def _flatten_channel_candidates(inv, epi_lat, epi_lon):
    """Aplana el inventario y devuelve tuplas (net, sta, loc, cha, lat, lon, dist_deg)
    ordenadas por distancia al epicentro."""
    out = []
    for net in inv:
        for sta in net:
            seen_loc_cha = set()
            for cha in sta:
                key = (sta.code, cha.location_code, cha.code)
                if key in seen_loc_cha:
                    continue
                seen_loc_cha.add(key)
                dist = _haversine_deg(epi_lat, epi_lon, sta.latitude, sta.longitude)
                out.append((net.code, sta.code, cha.location_code, cha.code,
                            sta.latitude, sta.longitude, dist))
    out.sort(key=lambda t: t[6])
    return out


def fetch_waveform_for_preset(preset_id):
    """Descarga la waveform de un preset, con caché local."""
    cache_path = CACHE_DIR / f"{preset_id}.json"
    if cache_path.exists():
        with open(cache_path) as f:
            return json.load(f)

    if preset_id not in PRESETS:
        raise KeyError(f"Preset desconocido: {preset_id}")
    p = PRESETS[preset_id]

    client = make_fdsn_client()
    origin = UTCDateTime(p["origin_time"])
    epi_lat = p["epicenter"]["lat"]
    epi_lon = p["epicenter"]["lon"]
    duration = p["duration_s"]

    # 1. Estaciones operativas en ese momento dentro del radio de búsqueda
    print(f"[{preset_id}] Buscando estaciones a <{p['search_radius_deg']}° del epicentro...", flush=True)
    inv = client.get_stations(
        starttime=origin - 60,
        endtime=origin + duration + 60,
        latitude=epi_lat,
        longitude=epi_lon,
        maxradius=p["search_radius_deg"],
        channel="BH?,HH?,LH?",
        level="channel",
    )
    candidates = _flatten_channel_candidates(inv, epi_lat, epi_lon)
    print(f"[{preset_id}] {len(candidates)} canales candidatos", flush=True)

    # 2. Probar candidatos en orden de proximidad hasta que uno devuelva datos
    tried = []
    chosen = None
    for net, sta, loc, cha, slat, slon, dist in candidates[:25]:  # tope para no machacar
        sid = f"{net}.{sta}.{loc}.{cha}"
        try:
            st = client.get_waveforms(net, sta, loc, cha,
                                      starttime=origin - 10,
                                      endtime=origin + duration)
            if len(st) and st[0].stats.npts > 100:
                chosen = (st, sid, slat, slon, dist)
                print(f"[{preset_id}] OK con {sid} (a {dist:.2f}°, {st[0].stats.npts} muestras)", flush=True)
                break
            else:
                tried.append({"station": sid, "reason": "muy pocos datos"})
        except FDSNException as e:
            tried.append({"station": sid, "reason": str(e)[:120]})
        except Exception as e:
            tried.append({"station": sid, "reason": f"{type(e).__name__}: {str(e)[:120]}"})

    if chosen is None:
        raise RuntimeError(json.dumps({
            "error": "no_station_data",
            "preset": preset_id,
            "tried": tried,
        }))

    st, station_id, slat, slon, dist_deg = chosen

    # 3. Pre-procesado: detrend + remuestreo a 100 Hz
    st.detrend("demean")
    tr = st[0]
    if abs(tr.stats.sampling_rate - TARGET_SAMPLE_RATE_HZ) > 0.01:
        if tr.stats.sampling_rate > TARGET_SAMPLE_RATE_HZ:
            tr.resample(TARGET_SAMPLE_RATE_HZ, no_filter=False)
        else:
            tr.interpolate(sampling_rate=TARGET_SAMPLE_RATE_HZ)

    # 4. A int16 — el Arduino procesa enteros más rápido que floats
    samples = tr.data.astype("int32").tolist()  # int32 da margen, el Arduino lo casteará

    result = {
        "id": preset_id,
        "name": p["name"],
        "magnitude": p["magnitude"],
        "epicenter": p["epicenter"],
        "depth_km": p["depth_km"],
        "origin_time": p["origin_time"] + "Z",
        "station": station_id,
        "station_distance_deg": round(dist_deg, 3),
        "sample_rate_hz": TARGET_SAMPLE_RATE_HZ,
        "duration_s": round(len(samples) / TARGET_SAMPLE_RATE_HZ, 2),
        "n_samples": len(samples),
        "samples": samples,
        "synthetic": False,
        "source": "EarthScope/IRIS FDSN",
    }

    with open(cache_path, "w") as f:
        json.dump(result, f)

    return result


# ============================================================
# MODO 3 — Waveform de un evento USGS arbitrario
# ============================================================

def _query_usgs_event(usgs_id):
    """Metadatos del evento desde el catálogo USGS (fdsnws-event, geojson).
    Devuelve la Feature o None si no existe."""
    url = ("https://earthquake.usgs.gov/fdsnws/event/1/query?"
           f"eventid={urllib.parse.quote(usgs_id)}&format=geojson")
    try:
        with urllib.request.urlopen(url, timeout=15) as resp:
            data = json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        if e.code in (400, 404, 204):
            return None
        raise
    # Con eventid, USGS devuelve una Feature ÚNICA; sin él, un FeatureCollection.
    if data.get("type") == "Feature":
        return data
    feats = data.get("features") or []
    return feats[0] if feats else None


def _fetch_waveform_core(origin, epi_lat, epi_lon, duration, search_radius, label):
    """Núcleo de descarga: misma lógica que el preset (búsqueda de estación por
    radio, iteración por proximidad, detrend + remuestreo a 100 Hz). Devuelve los
    campos de waveform en CUENTAS CRUDAS int32 (el escalado a m/s² lo hace el
    backend Node al streamear, igual que con los presets). Lanza RuntimeError con
    JSON no_station_data si ningún canal devuelve datos."""
    client = make_fdsn_client()
    print(f"[{label}] Buscando estaciones a <{search_radius}° del epicentro...", flush=True)
    inv = client.get_stations(
        starttime=origin - 60,
        endtime=origin + duration + 60,
        latitude=epi_lat,
        longitude=epi_lon,
        maxradius=search_radius,
        channel="BH?,HH?,LH?",
        level="channel",
    )
    candidates = _flatten_channel_candidates(inv, epi_lat, epi_lon)
    print(f"[{label}] {len(candidates)} canales candidatos", flush=True)

    # Optimización Modo 3: tope de 12 intentos (acota el peor caso de tiempo) y
    # se exige que la señal abarque al menos min_span SEGUNDOS de datos reales.
    # Filtrar por segundos (no por nº de muestras) es robusto al sample-rate:
    # un canal LH a 1 Hz tiene pocas muestras pero puede traer la traza completa,
    # mientras que el típico "casi vacío" (p.ej. 191 muestras a 100 Hz = 1.9 s) se
    # descarta correctamente.
    min_span = min(30.0, duration * 0.5)
    tried = []
    chosen = None
    for net, sta, loc, cha, slat, slon, dist in candidates[:12]:
        sid = f"{net}.{sta}.{loc}.{cha}"
        try:
            st = client.get_waveforms(net, sta, loc, cha,
                                      starttime=origin - 10,
                                      endtime=origin + duration)
            span = (st[0].stats.npts / st[0].stats.sampling_rate) if len(st) else 0.0
            if span >= min_span:
                chosen = (st, sid, dist)
                print(f"[{label}] OK con {sid} (a {dist:.2f}°, {span:.0f}s / {st[0].stats.npts} muestras)", flush=True)
                break
            else:
                tried.append({"station": sid, "reason": f"señal corta ({span:.1f}s < {min_span:.0f}s)"})
        except FDSNException as e:
            tried.append({"station": sid, "reason": str(e)[:120]})
        except Exception as e:
            tried.append({"station": sid, "reason": f"{type(e).__name__}: {str(e)[:120]}"})

    if chosen is None:
        raise RuntimeError(json.dumps({
            "error": "no_station_data",
            "event": label,
            "tried": tried,
        }))

    st, station_id, dist_deg = chosen
    st.detrend("demean")
    tr = st[0]
    if abs(tr.stats.sampling_rate - TARGET_SAMPLE_RATE_HZ) > 0.01:
        if tr.stats.sampling_rate > TARGET_SAMPLE_RATE_HZ:
            tr.resample(TARGET_SAMPLE_RATE_HZ, no_filter=False)
        else:
            tr.interpolate(sampling_rate=TARGET_SAMPLE_RATE_HZ)

    samples = tr.data.astype("int32").tolist()
    return {
        "station": station_id,
        "station_distance_deg": round(dist_deg, 3),
        "sample_rate_hz": TARGET_SAMPLE_RATE_HZ,
        "duration_s": round(len(samples) / TARGET_SAMPLE_RATE_HZ, 2),
        "n_samples": len(samples),
        "samples": samples,
    }


def fetch_waveform_for_event(usgs_id):
    """Descarga la waveform de un evento USGS arbitrario, con caché en events/.
    Mismo formato de salida que /preset/<id> (cuentas crudas + magnitud)."""
    cache_path = EVENTS_CACHE_DIR / f"{usgs_id}.json"
    if cache_path.exists():
        with open(cache_path) as f:
            return json.load(f)

    feat = _query_usgs_event(usgs_id)
    if feat is None:
        raise KeyError(f"Evento USGS no encontrado: {usgs_id}")

    props = feat.get("properties", {}) or {}
    geom = feat.get("geometry", {}) or {}
    coords = geom.get("coordinates", [None, None, None]) or [None, None, None]
    lon = coords[0] if len(coords) > 0 else None
    lat = coords[1] if len(coords) > 1 else None
    depth = coords[2] if len(coords) > 2 else None
    mag = props.get("mag")
    place = props.get("place", "") or ""
    time_ms = props.get("time")
    if lat is None or lon is None or time_ms is None:
        raise KeyError(f"Metadatos USGS incompletos: {usgs_id}")

    origin = UTCDateTime(time_ms / 1000.0)
    mag_val = float(mag) if mag is not None else 5.0
    # Ventana proporcional a la magnitud (entre 120 y 300 s).
    duration = int(min(300, max(120, round(mag_val * 30))))
    search_radius = 20.0

    try:
        core = _fetch_waveform_core(origin, lat, lon, duration, search_radius, usgs_id)
    except RuntimeError:
        # ¿Onda aún no archivada (evento muy reciente) o de verdad no hay datos?
        age_min = (UTCDateTime() - origin) / 60.0
        if age_min < 60:
            retry = max(5, int(60 - age_min))
            raise RuntimeError(json.dumps({
                "error": "waveform_not_available_yet",
                "retry_after_minutes": retry,
                "event_age_min": round(age_min, 1),
            }))
        raise

    result = {
        "id": usgs_id,
        "name": place,
        "place": place,
        "magnitude": mag_val,
        "epicenter": {"lat": lat, "lon": lon},
        "depth_km": depth,
        "origin_time": str(origin),
        "synthetic": False,
        "source": "USGS-FDSN-live",
        **core,
    }

    with open(cache_path, "w") as f:
        json.dump(result, f)

    return result


# ============================================================
# Rutas HTTP
# ============================================================

@app.route("/health")
def health():
    return jsonify({
        "status": "ok",
        "service": "seismolore-waveforms",
        "obspy_version": obspy.__version__,
        "python_version": sys.version.split()[0],
        "fdsn_base_client": "EARTHSCOPE (con fallback IRIS)",
    })


@app.route("/presets")
def presets():
    return jsonify(list_presets())


@app.route("/preset/<preset_id>")
def preset(preset_id):
    try:
        data = fetch_waveform_for_preset(preset_id)
        return jsonify(data)
    except KeyError as e:
        return jsonify({"error": "unknown_preset", "message": str(e)}), 404
    except RuntimeError as e:
        # mensaje JSON estructurado de no_station_data
        try:
            payload = json.loads(str(e))
            return jsonify(payload), 503
        except Exception:
            return jsonify({"error": "runtime_error", "message": str(e)}), 503
    except Exception as e:
        traceback.print_exc()
        return jsonify({
            "error": "unexpected",
            "type": type(e).__name__,
            "message": str(e),
        }), 500


@app.route("/event")
def event():
    usgs_id = request.args.get("id")
    if not usgs_id:
        return jsonify({"error": "missing_id"}), 400
    try:
        data = fetch_waveform_for_event(usgs_id)
        return jsonify(data)
    except KeyError as e:
        return jsonify({"error": "event_not_found", "message": str(e)}), 404
    except RuntimeError as e:
        # no_station_data o waveform_not_available_yet (JSON estructurado)
        try:
            payload = json.loads(str(e))
        except Exception:
            return jsonify({"error": "runtime_error", "message": str(e)}), 503
        return jsonify(payload), 503
    except Exception as e:
        traceback.print_exc()
        return jsonify({
            "error": "unexpected",
            "type": type(e).__name__,
            "message": str(e),
        }), 500


if __name__ == "__main__":
    print(f"SeismoLore waveform service en http://localhost:3003")
    print(f"  ObsPy {obspy.__version__} | Python {sys.version.split()[0]}")
    print(f"  Cache en: {CACHE_DIR}")
    app.run(host="127.0.0.1", port=3003, debug=False)
