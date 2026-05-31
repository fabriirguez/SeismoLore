"""
Repertorio de terremotos históricos disponibles para el Modo 2.
Cada preset describe los metadatos del evento y los parámetros de búsqueda
para descargar la waveform desde el FDSN.
"""

PRESETS = {
    "lorca-2011": {
        "name": "Lorca, España",
        "magnitude": 5.1,
        "date": "2011-05-11",
        "origin_time": "2011-05-11T16:47:24",
        "epicenter": {"lat": 37.717, "lon": -1.673},
        "depth_km": 4.0,
        "description": "Terremoto superficial en Murcia, daños severos en Lorca.",
        "search_radius_deg": 15.0,
        "duration_s": 120,
    },
    "tohoku-2011": {
        "name": "Tōhoku, Japón",
        "magnitude": 9.0,
        "date": "2011-03-11",
        "origin_time": "2011-03-11T05:46:24",
        "epicenter": {"lat": 38.297, "lon": 142.373},
        "depth_km": 29.0,
        "description": "Megaterremoto que provocó el tsunami y la crisis nuclear de Fukushima.",
        "search_radius_deg": 20.0,
        "duration_s": 300,
    },
    "nepal-2015": {
        "name": "Gorkha, Nepal",
        "magnitude": 7.8,
        "date": "2015-04-25",
        "origin_time": "2015-04-25T06:11:25",
        "epicenter": {"lat": 28.231, "lon": 84.731},
        "depth_km": 8.2,
        "description": "Terremoto devastador en el Himalaya.",
        "search_radius_deg": 20.0,
        "duration_s": 200,
    },
    "turquia-2023": {
        "name": "Pazarcık, Turquía",
        "magnitude": 7.8,
        "date": "2023-02-06",
        "origin_time": "2023-02-06T01:17:34",
        "epicenter": {"lat": 37.166, "lon": 37.042},
        "depth_km": 17.9,
        "description": "Doblete sísmico Turquía-Siria, ~60.000 fallecidos.",
        "search_radius_deg": 20.0,
        "duration_s": 240,
    },
}


def list_presets():
    """Devuelve resumen ligero (sin parámetros internos) para el endpoint /presets."""
    return [
        {
            "id": pid,
            "name": p["name"],
            "magnitude": p["magnitude"],
            "date": p["date"],
            "epicenter": p["epicenter"],
            "depth_km": p["depth_km"],
            "description": p["description"],
        }
        for pid, p in PRESETS.items()
    ]
