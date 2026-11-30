# OceanLens AI

A dependency-light MVP for collecting NOAA, IOOS, and OOI ocean observations, matching optional satellite records, and surfacing evidence-based anomalies.

## Live app

**[Open OceanLens AI](https://oceanlens-ai.onrender.com)**

The free service can take several seconds to wake after a period of inactivity.

## Run it

Requires Node.js 24.13 or newer within the Node.js 24 release line.

```powershell
npm start
```

Open `http://localhost:3000`.

The app uses an in-memory runtime store. Data resets whenever the server restarts.

## Deploy on Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/jholitzke-dev/oceanlens-ai)

The included `render.yaml` creates a free Node web service, checks `/api/health`, and automatically deploys new commits from the linked default branch. Free services can spin down while idle, so the first request after inactivity may take longer.

## What is included

- A responsive marine-operations dashboard
- A searchable global ocean map accepting named regions or exact coordinates
- Esri World Imagery basemap for visual context only
- Live NOAA NDBC buoy and IOOS Glider DAC discovery with coverage-gap reporting
- A surface-to-6,000 m depth anomaly explorer that distinguishes satellite, profiling, Deep Argo, and sonar evidence
- Automatic synchronization of NOAA NDBC's free public latest-observations feed every 10 minutes
- Real underwater glider profiles from the public IOOS Glider DAC
- OOI Endurance and Pioneer glider observations relayed through IOOS
- Ephemeral storage with no long-term database retention
- Real NOAA NDBC station observations and station history
- Time-series views for the variables actually reported by a selected NOAA station
- Evidence-based statistical flags computed only from real station history
- A JSON ingestion endpoint for real devices or data pipelines

## Ingest a reading

Set `OCEANLENS_INGEST_TOKEN` to a long, random secret in the server environment
(in Render, use the service's Environment settings). Ingestion is disabled with
HTTP 503 when no token is configured. Both sensor and satellite submissions
require `Authorization: Bearer <token>`; missing or incorrect tokens receive 401.
Keep this key in your device or pipeline's secret store. Never put it in frontend
JavaScript, URLs, commits, or a browser's local storage.

For local development, set `$env:OCEANLENS_INGEST_TOKEN` before starting the server
and use the same environment value in the client below. JSON bodies are limited
to 64 KiB; coordinates must be numeric and within latitude/longitude bounds.
The dashboard and public observation reads remain accessible without this key.

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/oceanlens/sensors `
  -Headers @{ Authorization = "Bearer $env:OCEANLENS_INGEST_TOKEN" } `
  -ContentType "application/json" `
  -Body '{
    "sensor_id": "your-real-sensor-id",
    "latitude": 36.72,
    "longitude": -122.08,
    "timestamp": "2026-06-20T12:00:00Z",
    "depth_meters": 20,
    "temperature": 12.4,
    "salinity": 33.7,
    "dissolved_oxygen": 7.9,
    "chlorophyll": 1.8,
    "turbidity": 1.2,
    "source": "your instrument or provider",
    "provenance": "observed"
  }'
```

## Production path

1. Add MQTT/LoRaWAN or vendor webhooks for deployed instruments.
2. Add a satellite pipeline for Sentinel-2/3, Landsat, or a commercial provider.
3. Move SQLite to PostgreSQL + PostGIS and store imagery in object storage.
4. Add calibration, quality flags, lineage, units, and device health tables.
5. Train spatial-temporal models after enough labeled field data exists.
6. Add authentication, organizations, alert routing, and audit logging.

The app does not generate simulated environmental readings. Unsupported points and depths display an unavailable state.

## Global explorer status

The satellite basemap is requested from Esri and is visual context only; it is never treated as measurement data. The operational platform map contains only currently connected NOAA NDBC and IOOS Glider DAC feeds. Additional Argo, OOI, and regional ERDDAP connectors can be added later.

Depth results appear only when a selected platform provides a real profile; surface buoys and unsupported points remain unavailable.

Public IOOS and OOI glider profiles activate real depth views when selected. Direct OOI M2M access for fixed and cabled arrays requires OOI API credentials.

NOAA NDBC stations and their latest reported water temperature, air temperature, wind, waves, and pressure are live public observations. Click the live-status pill to request a refresh. Concurrent manual refreshes share one request, and subsequent refreshes reuse its result for 60 seconds.

## Security checks

Run `npm run check` and `npm test`. Tests use an isolated local server and mocked
upstream feeds; they do not submit readings to the live service. The ingestion
key protects writes, not access to the dashboard or the visibility of its HTML
and JavaScript.

## Encrypted device submissions (prototype)

The optional device path uses HPKE with ML-KEM-768, HKDF-SHA256, and AES-256-GCM.
It uses the `hpke` Node package and Python `cryptography`, rather than a custom
cryptographic construction. The post-quantum HPKE extensions and Node Web Crypto
APIs used here are still evolving. This is an interoperability prototype, not a
cryptographic audit or FIPS validation.

An operator must configure a separate `OCEANLENS_PQ_SEED` environment secret:
32 cryptographically random bytes encoded as standard base64. Keep it independent
of `OCEANLENS_INGEST_TOKEN`. A Render Blueprint can generate it internally with
`generateValue: true`; no seed value belongs in source control. It deterministically
recovers the same recipient key on restart. Rotating this seed changes the public
key, so devices must receive a newly pinned recipient descriptor.

After configuration, `GET /api/device-encryption-key` returns only the public
descriptor. Verify its fingerprint through a trusted administrative channel and
provision that descriptor onto devices as a local JSON file. The Python client
does not fetch or silently replace a pinned key. Merely downloading it over
ordinary HTTPS is not independent post-quantum server authentication.

Install `device/requirements.txt` in a device-side Python environment, configure
`OCEANLENS_INGEST_TOKEN` there, then run:

```text
python device/submit.py --server https://oceanlens-ai.onrender.com --key-file recipient.json --reading reading.json
```

Use `--target satellites` for satellite submissions. The client encrypts the
credential and observation together and sends them over HTTPS. It refuses
redirects and never prints a token or decrypted observation. The server returns
an acknowledgement, not the submitted reading. The encrypted plaintext limit is
32 KiB, including its metadata. Devices need clocks accurate to within five minutes.

Set `OCEANLENS_REQUIRE_ENCRYPTED_INGEST=true` to reject the older sensor and satellite
submission paths. Until this is set, authenticated legacy submissions remain
available for migration; enabling the optional receiver alone does not require
devices to use it. Missing or invalid encryption configuration fails closed on
the encrypted path. The public dashboard and upstream public feeds are unaffected.

Scope and limits:

- Readings are decrypted inside the app for processing and remain visible through
  the public dashboard and observation APIs, by design.
- This does not encrypt browser storage, downloaded exports, server memory,
  upstream NOAA/IOOS feeds, or Render's HTTPS layer with post-quantum algorithms.
- Replay markers are bounded and held in one process for the validity window.
  Restarts or multiple replicas require a shared durable replay store before
  using this for consequential ingestion. It does not provide per-device identity
  or per-device key revocation; the existing credential is shared.
- Static recipient keys do not provide forward secrecy if the recipient seed is
  later compromised. Establish a rotation and recovery policy before production.

`npm test` includes Python-to-Node interoperability checks. Install the Python
requirements first; set `OCEANLENS_TEST_PYTHON` if the executable is not `python3`.
The tests generate temporary in-memory test keys, never production keys.

## Data retention

- NOAA snapshots overwrite the previous in-memory feed cache.
- Device ingestion retains at most 500 readings per station and source while the server is running.
- Restarting the server clears all runtime observations.
- No production database or historical archive is required in this mode.
