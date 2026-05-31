<p align="center">
  <img src="docs/images/logo-worldlore.png" alt="WorldLore logo" width="160"/>
</p>

<h1 align="center">SeismoLore</h1>

<p align="center">
  <i>A citizen seismograph that detects local vibrations with custom hardware<br>
  and validates them in real time against the global USGS earthquake catalogue —<br>
  with the ability to replay any real earthquake's waveform on the device itself.</i>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Arduino-00979D?style=for-the-badge&logo=arduino&logoColor=white" alt="Arduino"/>
  <img src="https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node.js"/>
  <img src="https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB" alt="React"/>
  <img src="https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white" alt="Python"/>
  <img src="https://img.shields.io/badge/ObsPy-FF7700?style=for-the-badge" alt="ObsPy"/>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge" alt="MIT License"/></a>
  <img src="https://img.shields.io/badge/UCJC-2025--2026-1e90ff?style=for-the-badge" alt="UCJC"/>
  <img src="https://img.shields.io/badge/status-stable-2ea44f?style=for-the-badge" alt="Status"/>
</p>

<p align="center">
  <a href="#-the-three-modes"><b>Features</b></a> &nbsp;·&nbsp;
  <a href="#-hardware"><b>Hardware</b></a> &nbsp;·&nbsp;
  <a href="#-quick-start"><b>Quick start</b></a> &nbsp;·&nbsp;
  <a href="DEMO.md"><b>Demo script</b></a> &nbsp;·&nbsp;
  <a href="INFORME.pdf"><b>Report (PDF)</b></a>
</p>

<p align="center">
  <img src="docs/images/01-hero-setup.jpg" alt="SeismoLore — laptop dashboard with the live Arduino sensor" width="820"/>
</p>

<p align="center">
  <sub>Part of the <a href="#-part-of-the-worldlore-ecosystem"><b>WorldLore</b></a> ecosystem · Final project for <i>UCJC 2025–2026</i></sub>
</p>

---

## 📑 Contents

1. [▸ What is SeismoLore?](#-what-is-seismolore)
2. [▸ The three modes](#-the-three-modes)
3. [▸ Architecture](#-architecture)
4. [▸ Hardware](#-hardware)
5. [▸ Quick start](#-quick-start)
6. [▸ How it works (in depth)](#-how-it-works-in-depth)
7. [▸ Validation results](#-validation-results)
8. [▸ Tech stack](#-tech-stack)
9. [▸ Repository layout](#-repository-layout)
10. [▸ Part of the WorldLore ecosystem](#-part-of-the-worldlore-ecosystem)
11. [▸ Academic context](#-academic-context)
12. [▸ License](#-license)

---

## ▸ What is SeismoLore?

A homemade seismic detection system that combines a **local sensor** (Arduino +
MPU6050 accelerometer) with **official USGS data** and **automatically
correlates** them to verify whether a detected vibration matches a real
earthquake.

### The problem

A homemade vibration sensor on an Arduino picks up everything all the time: a
truck, a slamming door, a thump on the desk… **how do you know whether what you
just detected was actually an earthquake?**

SeismoLore answers that by **fusing three sources of information**:

- The hardware sensor itself.
- The USGS `all_day` feed (every earthquake worldwide in the last 24 h, polled
  every 60 s).
- The FDSN waveform service (real recorded seismograms from stations around the
  world, on demand).

Every detection produced by the Arduino is automatically checked against the
USGS catalogue inside a ±30-minute window. If a match exists, the detection is
labelled **"correlated"** with that event (magnitude, place and USGS link).

---

## ▸ The three modes

A radio in the web UI (and the button on every earthquake of the map) switches
between three operating modes — all of them feed the same on-device state
machine (P-wave / S-wave detection + Richter classification).

### ▪ Mode 1 — Live sensor

Hit the desk near the Arduino. The MPU6050 detects the vibration, the LEDs
sequence **green → yellow → red**, the buzzer chirps briefly, and a detection
card appears on the dashboard with amplitude, P-to-S delta and any USGS event
that matches it temporally.

### ▪ Mode 2 — Replay a historic earthquake

<p align="center">
  <img src="docs/images/02-web-tohoku-replay.jpg" alt="Tōhoku 2011 replay in progress: dashboard with map, control panel and detection cards" width="820"/>
</p>

Four famous earthquakes are pre-cached and ready to replay instantly:

| Preset | Real magnitude | Station chosen automatically |
|---|---|---|
| Lorca, Spain (2011) | M5.1 | XB.PS61 (IberArray temporary array) |
| Tōhoku, Japan (2011) | M9.0 | PS.TSK (Tsukuba) |
| Gorkha, Nepal (2015) | M7.8 | IO.EVN (Indian Ocean GSN) |
| Pazarcık, Turkey (2023) | M7.8 | KO.GAZ (KOERI national network) |

Selecting a preset flies the map to its epicentre and marks it with a pulsing
cyan circle. Pressing **▶ Replay** streams the real waveform sample by sample
over USB serial to the Arduino, which runs its FSM on the data as if it were
sensing it live — yellow LED at the P-wave arrival, red LED + alarm tone at the
S-wave, and a final detection card with the inferred magnitude.

<p align="center">
  <img src="docs/images/03-web-lorca-epicenter.jpg" alt="Lorca epicentre highlighted on the map during replay" width="820"/>
</p>

### ▪ Mode 3 — Replay *any* recent earthquake from USGS

Click any earthquake on the live USGS layer of the map → popup → **"▶ Replay
this earthquake"**. The backend asks the Python service for the event's
waveform; the Python service queries the USGS catalogue for the event metadata,
runs a **dynamic FDSN station search** by geographic proximity to the epicentre,
downloads the seismogram, resamples it to 100 Hz, and streams it to the Arduino
exactly like Mode 2. The resulting detection card is tagged **"USGS · <id>"** to
distinguish it from preset replays.

> Recommended for the live demo: events of **M ≥ 4.5** — they download in
> 3–18 s and yield full, clean waveforms. Smaller events still work but are
> slower (≈30 s) and the magnitude proxy inflates them.

---

## ▸ Architecture

The three modes share a single pipeline. The waveform never lives in the
Arduino's flash — it is **streamed sample by sample over USB serial** (the only
way to fit ~13 000 samples on a UNO with 2 KB of RAM, just like a professional
seismograph).

```
 ┌────────────┐    USB serial    ┌──────────────┐    HTTP    ┌────────────┐
 │   Arduino   │ ──────────────► │   Backend    │ ─────────► │  Frontend  │
 │ UNO + IMU   │  JSON per line  │   Node.js    │   /api/*   │  Vite +    │
 │ FSM P/S     │ ◄────────────── │   + SQLite   │            │  React +   │
 └────────────┘  SAMPLE / cmds   │              │            │  Leaflet   │
                                 │   ▲ /preset, │            └────────────┘
                                 │   │ /event   │
                                 │              │
                                 │ Python +     │
                                 │ ObsPy (Flask)│
                                 │ FDSN client  │
                                 └──────────────┘
                                        ▲ every 60 s
                                        │
                                  USGS all_day feed
                                  (GeoJSON, 3000+ events)
```

Three OS processes:

| Service | Port | Stack | Role |
|---|---|---|---|
| Frontend | `5180` | Vite + React + Leaflet | Dashboard, control panel, USGS map |
| Backend  | `3002` | Node.js + Express + SQLite + serialport | Serial I/O, REST API, USGS sync, persistence |
| Waveforms | `3003` | Python (conda env) + Flask + ObsPy | FDSN downloads + cache for presets and live events |

A custom serial protocol carries replays to the Arduino:

```
backend ──► REPLAY_START:<label>:<n>\n
backend ──► SAMPLE:<float>\n        × n     (~83 Hz, with headroom)
backend ──► REPLAY_END\n            (sent twice with a drain pause, reliability)
arduino ──► {"event":"detection",...}\n      when the FSM closes
```

---

## ▸ Hardware

<p align="center">
  <img src="docs/images/04-hardware-components.jpg" alt="Arduino UNO + MPU6050 + 3 LEDs + buzzer + servo on a breadboard, all powered" width="640"/>
</p>

| Pin | Component |
|---|---|
| A4 / A5 | MPU6050 IMU (I²C: SDA / SCL) |
| 5 V / GND | Power rails for the breadboard |
| D5 | Green LED (idle) |
| D6 | Yellow LED (P-wave detected) |
| D7 | Red LED (S-wave detected) |
| D8 | Passive buzzer |
| D9 | SG90 servo (visual "needle"), with 100 µF cap for stability |
| 12 / 11 / 4 / 3 / A1 / A0 | 16×2 LCD in 4-bit parallel mode |

<p align="center">
  <img src="docs/images/05-hardware-servo.jpg" alt="Hardware layout: Arduino + breadboard + servo" width="640"/>
</p>

> Each LED has a 220 Ω resistor in series to GND. The servo's 100 µF capacitor
> across VCC/GND damps the inrush current that would otherwise brown out the
> ATmega when the needle moves.

The on-device firmware
([`arduino/sketch3_multimodo/sketch3_multimodo.ino`](arduino/sketch3_multimodo/sketch3_multimodo.ino))
implements:

- A **finite-state machine** `IDLE → ONDA_P → ONDA_S → FINALIZADO` with
  adaptive thresholds (0.5 m/s² for P, 2.0 m/s² for S) and an adaptive S-wave
  timeout (8 s in live sensor mode, 90 s in replay mode to capture full
  envelopes).
- A **shared time base**: the FSM advances per-sample, not per wall-clock
  millisecond. That makes the same FSM correct in both live and replay modes
  regardless of the streaming rate.
- **Robust serial command parsing** (`REPLAY_START`, `SAMPLE`, `REPLAY_END`,
  `PING`) with a non-blocking line buffer.
- **Self-protective actuators**: the servo moves *gradually* (steps of 2° every
  15 ms) and *detaches* afterwards to minimise current spikes; the detection
  JSON is always emitted *before* moving any actuator, so the result reaches the
  backend even if a power dip glitches the board.

---

## ▸ Quick start

### Prerequisites

- macOS / Linux with USB.
- Node.js 18+ and npm.
- Python 3.11+ in a conda or venv environment with `obspy`, `flask`, `flask-cors`.
- An Arduino UNO R3 with the wiring above, sketch already flashed
  (`arduino/sketch3_multimodo/sketch3_multimodo.ino`).

### One-time setup

```bash
# clone
git clone https://github.com/fabriirguez/SeismoLore.git
cd SeismoLore

# backend dependencies
cd backend && npm install && cd ..

# frontend dependencies
cd frontend && npm install && cd ..

# python service (in your conda env of choice)
pip install -r backend/python/requirements.txt
```

### Run (three terminals)

```bash
# Terminal 1 — Python waveform service
python backend/python/waveform_service.py

# Terminal 2 — Node backend (replace the port with `ls /dev/cu.usbserial-*`)
cd backend
ARDUINO_PORT=/dev/cu.usbserial-110 node server.js

# Terminal 3 — Frontend
cd frontend
npm run dev
```

Open **<http://127.0.0.1:5180>** and confirm the indicator says
**"Arduino conectado"** in green. The full demo script lives in
**[DEMO.md](DEMO.md)**.

---

## ▸ How it works (in depth)

### Live sensor (Mode 1)
The MPU6050 is read at 100 Hz. The sketch computes the dynamic acceleration
module (with the static gravity offset subtracted by an automatic 2-second
calibration at boot) and feeds it to the FSM. A P-wave threshold crossing turns
on the yellow LED; an S-wave crossing turns on the red LED + buzzer; an event
that closes (sustained calm or safety timeout) emits a JSON detection over
serial.

### Replay (Modes 2 & 3)
- **Mode 2** waveforms come from `backend/python/cache/<preset>.json` (the four
  pre-downloaded presets), so they start instantly.
- **Mode 3** waveforms come from a dynamic FDSN download triggered by the
  user's click on the map. The Python service queries the USGS event API for
  the event's epicentre + origin time, then runs a station search by geographic
  proximity (`maxradius` = 20°, channels `BH?,HH?,LH?`) and downloads from the
  first station that returns a non-empty seismogram of at least 30 s. The
  result is cached on disk for future instant replays.

The backend rectifies the raw counts (|x|) and normalises so the peak maps to
`real_magnitude × 2.2 m/s²`, then streams sample-by-sample at ~83 Hz to the
Arduino. The on-device FSM treats the incoming samples as if they were live
sensor readings.

### USGS correlation
Every saved detection is checked against the local `usgs_events` table (synced
every 60 s from the `all_day` feed). If any event falls within ±30 minutes of
the detection's timestamp, the closest one is recorded in the
`correlated_with` column and shown as a green "✓ USGS:…" badge in the
detection card.

### Self-recovery
A **backend watchdog** monitors the Arduino's silence. If, outside of an active
replay, no serial line is received for >6 s (in sensor mode the Arduino
otherwise streams telemetry constantly), the backend automatically closes and
reopens the port — which toggles DTR and resets the board. End-to-end recovery
is ~8 s with no user action.

Combined with a software I²C timeout (`Wire.setWireTimeout(25 ms, true)`) on
the Arduino side, the system tolerates flaky breadboard contacts that would
otherwise freeze the firmware.

---

## ▸ Validation results

End-to-end validation with real earthquakes and the connected hardware.

### Mode 2 — Historic presets

| Preset | Catalogue magnitude | Arduino-reported | Peak amplitude | ΔT (P–S) |
|---|---|---|---|---|
| Lorca, Spain (2011) | M5.1 | **M5** | 11.22 m/s² | 4890 ms |
| Tōhoku, Japan (2011) | M9.0 | **M7** (saturated) | 19.80 m/s² | 570 ms |
| Gorkha, Nepal (2015) | M7.8 | **M6** | 17.16 m/s² | 860 ms |
| Pazarcık, Turkey (2023) | M7.8 | **M6** | 17.16 m/s² | 360 ms |

### Mode 3 — Live USGS events

| USGS ID | Place | Catalogue | Arduino | Station |
|---|---|---|---|---|
| `us6000szxh` | 31 km ENE of La Paz, Philippines | M5.0 | **M5** | IU.DAV (Davao) |
| `us6000swmi` | 22 km ESE of Farkhār, Afghanistan | M4.1 | M5 | TJ.MANEM |
| `us6000szjs` | 296 km NW of Nagqu, China | M5.1 | **M5** | IC.LSA (Lhasa) |

In the Nagqu test the LED sequence behaved exactly as predicted by an offline
FSM simulation: dark during the pre-event noise → **P-wave / yellow at ~47 % of
the playback** → **S-wave / red + 3-second alarm at ~48 %** → detection at the
final force-close, with the Arduino remaining responsive afterwards (watchdog
did not need to intervene).

> The reported magnitude is a normalised proxy (the backend scales each
> waveform so its peak maps to `real_magnitude × 2.2 m/s²`), which is faithful
> for M ≥ 4.5 events. The pipeline preserves the *relative* magnitude across
> events; the absolute value is not an independent seismological measurement.

---

## ▸ Tech stack

<p align="center">
  <img src="https://img.shields.io/badge/Arduino-ffffff?style=for-the-badge&logo=arduino&logoColor=ffffff&labelColor=000000" alt="Arduino"/>
  <img src="https://img.shields.io/badge/C%2B%2B-ffffff?style=for-the-badge&logo=c%2B%2B&logoColor=ffffff&labelColor=000000" alt="C++"/>
  <img src="https://img.shields.io/badge/Node.js-ffffff?style=for-the-badge&logo=nodedotjs&logoColor=ffffff&labelColor=000000" alt="Node.js"/>
  <img src="https://img.shields.io/badge/Express-ffffff?style=for-the-badge&logo=express&logoColor=ffffff&labelColor=000000" alt="Express"/>
  <img src="https://img.shields.io/badge/SQLite-ffffff?style=for-the-badge&logo=sqlite&logoColor=ffffff&labelColor=000000" alt="SQLite"/>
  <img src="https://img.shields.io/badge/Vite-ffffff?style=for-the-badge&logo=vite&logoColor=ffffff&labelColor=000000" alt="Vite"/>
  <img src="https://img.shields.io/badge/React-ffffff?style=for-the-badge&logo=react&logoColor=ffffff&labelColor=000000" alt="React"/>
  <img src="https://img.shields.io/badge/Leaflet-ffffff?style=for-the-badge&logo=leaflet&logoColor=ffffff&labelColor=000000" alt="Leaflet"/>
  <img src="https://img.shields.io/badge/Python-ffffff?style=for-the-badge&logo=python&logoColor=ffffff&labelColor=000000" alt="Python"/>
  <img src="https://img.shields.io/badge/Flask-ffffff?style=for-the-badge&logo=flask&logoColor=ffffff&labelColor=000000" alt="Flask"/>
  <img src="https://img.shields.io/badge/ObsPy-ffffff?style=for-the-badge&labelColor=000000" alt="ObsPy"/>
</p>

- **Firmware**: C++ (Arduino IDE), Adafruit MPU6050 + Sensor libs, LiquidCrystal, Servo, AVR Wire with timeout.
- **Backend**: Node.js 18, Express 5, better-sqlite3, node-fetch, `serialport` v13.
- **Frontend**: Vite 8, React 19, react-leaflet 5, custom dark CSS.
- **Waveform service**: Python 3.11, Flask 3, Flask-CORS, **ObsPy 1.5** (FDSN client, MiniSEED, resampling).
- **Data sources**: USGS `fdsnws-event` (catalogue) and `fdsnws-dataselect` via the FDSN client (waveforms, EarthScope/IRIS fallback).

---

## ▸ Repository layout

```
SeismoLore/
├── arduino/
│   ├── sketch1_lectura_basica/    # first sketch — bare MPU6050 read for sanity check
│   └── sketch3_multimodo/         # final firmware (3 modes, FSM, watchdog-friendly)
├── backend/
│   ├── server.js                  # Node REST API + serial I/O + USGS sync + watchdog
│   ├── package.json
│   └── python/
│       ├── waveform_service.py    # Flask service: /presets /preset/<id> /event /health
│       ├── presets.py             # 4 famous earthquakes metadata
│       └── requirements.txt
├── frontend/
│   ├── src/App.jsx                # dashboard, map, control panel, detection cards
│   ├── src/App.css                # dark theme
│   └── vite.config.js             # fixed port 5180
├── docs/
│   └── images/                    # screenshots and hardware photos
├── README.md                      # this file
├── DEMO.md                        # step-by-step demo script
├── BITACORA.es.md                 # original construction log (Spanish)
├── INFORME_FASE3.md               # Phase 3 technical report (Spanish)
├── INFORME.pdf                    # full academic report (Spanish, 38 pages)
└── LICENSE
```

---

## ▸ Part of the WorldLore ecosystem

<p align="center">
  <img src="docs/images/logo-worldlore.png" alt="WorldLore" width="90"/>
</p>

SeismoLore is one of the projects in the **WorldLore** ecosystem — a family of
tools sharing the *"Lore"* suffix that aims to make complex real-world data
(seismology, geopolitics, climate, history…) tangible through real-time
visualisation and physical interaction. WorldLore itself is the parent platform
(Express API + Vite frontend + landing). SeismoLore is the first physical-IO
component, intentionally built on its own ports (`3002`/`3003`/`5180`) so it
can coexist with the WorldLore stack on the same machine.

---

## ▸ Academic context

Final project for **Universidad Camilo José Cela (UCJC), 2025–2026**. Three
companion documents are kept in the repository:

- **[BITACORA.es.md](BITACORA.es.md)** — original construction log in Spanish,
  step by step, including incidents and how they were resolved.
- **[INFORME_FASE3.md](INFORME_FASE3.md)** — Phase 3 technical report covering
  Mode 3 (live USGS replay) and the stability hardening work.
- **[INFORME.pdf](INFORME.pdf)** — full academic report (Spanish, 38 pages).

A talking point that consistently lands with reviewers: the **dynamic FDSN
station selection by geographic proximity** isn't hardcoded — for the Lorca
preset it autonomously picks `XB.PS61` (a node of the **IberArray** temporary
deployment across the Iberian Peninsula from 2007–2012) over the permanent
Madrid station PAB (which is ~380 km from the epicentre), demonstrating that
the search strategy meaningfully exploits temporary dense networks that a
hardcoded script would miss.

---

## ▸ License

[MIT](LICENSE) — feel free to learn from it, fork it, extend it. If you build
something interesting on top, drop me a line.

---

<p align="center">
  <sub>Built for <b>UCJC 2025–2026</b> · Part of the <b>WorldLore</b> ecosystem</sub><br>
  <sub>If you found this interesting, consider giving it a ⭐</sub>
</p>
