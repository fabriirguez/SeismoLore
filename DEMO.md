# SeismoLore — Demo Script

Step-by-step instructions for presentation day, assuming you arrive with the
Arduino disconnected.

---

## 1. Startup (5 minutes before)

### a) Plug in the Arduino
Connect it via USB. **The sketch is already burned into the Arduino's flash
memory** — you don't need to open the Arduino IDE or re-upload anything. In
fact, **don't open the Arduino IDE**: its Serial Monitor steals the serial
port and breaks detections.

### b) Verify the serial port name
```bash
ls /dev/cu.usbserial-*
```
Usually `/dev/cu.usbserial-110`. If you see another number, use it in step (c).

### c) Start the three services (three terminals)

**Terminal 1 — Python service (waveforms):**
```bash
/opt/anaconda3/envs/seismolore/bin/python ~/Documents/SeismoLore/backend/python/waveform_service.py
```

**Terminal 2 — Node backend (with the Arduino):**
```bash
cd ~/Documents/SeismoLore/backend
ARDUINO_PORT=/dev/cu.usbserial-110 node server.js
```
*(if step (b) returned a different port, use it here)*

**Terminal 3 — Frontend:**
```bash
cd ~/Documents/SeismoLore/frontend
npm run dev
```

### d) Open the web UI and verify
Open **<http://127.0.0.1:5180>**. Confirm:
- The map loads with USGS earthquakes.
- In the right-hand panel, **● Arduino conectado** is **green**.

If it's green, you're ready to start.

---

## 2. The script (three modes, from simple to technical)

### Mode 1 — Live sensor (instant, start here)
1. Leave the radio on **"Sensor en vivo"**.
2. **Tap the table moderately hard** near the Arduino.
3. LEDs sequence green → yellow → red + short beep (~2 s).
4. A **detection card** appears on the web with amplitude, ΔT and the matching
   USGS correlation (if any).
> *"The hardware detects real vibration and compares it against the global
> seismic catalogue in real time."*

### Mode 2 — Replay a historic earthquake
1. Radio: **"Reproducir terremoto histórico"** → choose **Lorca, España (M5.1)**.
2. The map **flies to Spain** and shows the **epicentre in cyan**.
3. Press **▶ Reproducir**. Progress bar starts; the Arduino: yellow (~45 s) →
   red + alarm.
4. When it ends (~2.5 min): a card with **"REPLAY · lorca-2011" · M5** appears.
> *"I'm replaying the REAL waveform recorded by FDSN stations; the Arduino
> processes it as if it were sensing it live."*

Magnitudes for the four pre-cached presets (instant): **Lorca M5 · Tōhoku M7 ·
Nepal M6 · Turkey M6**.

### Mode 3 — Replay a recent USGS earthquake (the finale)
1. On the map, **click an earthquake with M ≥ 4.5** (orange/red ones) → popup
   → **"▶ Reproducir este terremoto"**.
2. Progress bar with "Terremoto USGS: {place}"; the Arduino reacts the same way.
3. Final card with the **"USGS · {id}"** chip.
> *"Any earthquake that happened in the world today, replayed on my own
> hardware."*

---

## 3. Golden rules

- **Don't open the Arduino IDE / Serial Monitor** while demoing (it steals the
  serial port).
- **One replay at a time** (the button is locked until the current one ends).
- In Mode 3, **click M ≥ 4.5 earthquakes** (smaller / grey ones take ~30–40 s
  to download and the magnitude proxy inflates them).
- Replays last **2–3 min**: launch them and keep talking while they run.
- **If the Arduino freezes, DO NOT press its reset button.** The backend has a
  *watchdog* that resets it automatically in ~8 s (you'll see the indicator go
  red briefly and back to green).

---

## 4. Plan B (if something fails)

| Symptom | Fix |
|---|---|
| "Arduino" indicator is yellow/red | Wait ~8 s: the watchdog resets it on its own. |
| Still red after 15 s | In Terminal 2: `Ctrl+C`, then re-run the `ARDUINO_PORT=… node server.js` command. |
| "Could not connect to the server" in the web | Reload (Cmd+R). If it persists, check Terminal 2 (the backend) is running. |
| Mode 3: "No station data" toast | That earthquake has no waveform available; click a different one (prefer M ≥ 4.5). |
| Port isn't `-110` | `ls /dev/cu.usbserial-*` and use the correct name when launching the backend. |
| Replay won't start ("replay in progress") | Another replay is still active; wait for it to finish. |

---

## 5. Technical talking points (for questions)

- **Dynamic FDSN station selection** by geographic proximity (not hardcoded).
- **Quantitative comparison** of SeismoLore vs. the official USGS catalogue.
- **Professional architecture**: the waveform is *streamed sample by sample*
  over serial because it doesn't fit in the Arduino's 2 KB of RAM — like a real
  seismograph.
- **On-device FSM** for P/S wave detection and magnitude classification.
- Three data sources: live physical sensor, historic repertoire, USGS catalogue
  in (near) real time.

---

## Shutdown (when finished)
- `Ctrl+C` in the three terminals.
- Unplug the Arduino.
