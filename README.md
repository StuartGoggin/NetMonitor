# Network Watch

`Network Watch` is a local network diagnostic and monitoring app that:

- Runs continuous connectivity probes (DNS, TCP, HTTP)
- Captures network throughput at each sample (RX/TX/total)
- Tracks state transitions (`online`, `degraded`, `offline`)
- Stores sample history and completed outages
- Shows a local dashboard for outage history and diagnostics

## Quick Start

1. Run:

```powershell
npm start
```

2. Open:

`http://localhost:4280`

The app starts monitoring immediately and keeps history in:

- `data/samples.jsonl`
- `data/outages.jsonl`

## Desktop App (Installable)

You can package this as a Windows installer (`.exe`) using Electron.

1. Install dependencies:

```powershell
npm install
```

2. Run as desktop app (without installer):

```powershell
npm run desktop
```

3. Build Windows installer:

```powershell
npm run dist:win
```

Installer output is written to:

- `dist\` (NSIS `.exe` installer)

Branding/publisher metadata configured for the installer:

- App icon: `build/icon.ico`
- Publisher name: `Stuart Goggin`

When installed, monitoring data is stored in the app data folder (not the install directory), typically:

- `%APPDATA%\Network Watch\data\`

## What It Diagnoses

Each sample runs:

- DNS lookup (`google.com` by default)
- TCP probe (`1.1.1.1:53` by default)
- HTTP probe (`https://www.gstatic.com/generate_204` by default)

From these, the app classifies likely issues, e.g.:

- `dns_failure`
- `http_reachability_failure`
- `network_disconnected_or_gateway_unreachable`
- `partial_connectivity_failure`

## Throughput Graph

The dashboard includes an interactive live throughput chart:

- Hover to inspect per-sample bandwidth
- Toggle series: total, download (RX), upload (TX)
- View latest, average, and peak throughput in the selected time window

Throughput is sampled from Windows adapter counters (`Get-NetAdapterStatistics`) and converted to per-second rates between checks.

## Configuration

You can customize probes and timing with environment variables:

- `PORT` (default `4280`)
- `MONITOR_INTERVAL_MS` (default `15000`)
- `SAMPLE_RETENTION_DAYS` (default `14`)
- `OUTAGE_RETENTION_DAYS` (default `90`)
- `DNS_HOST` (default `google.com`)
- `TCP_HOST` (default `1.1.1.1`)
- `TCP_PORT` (default `53`)
- `HTTP_URL` (default `https://www.gstatic.com/generate_204`)
- `CHECK_TIMEOUT_MS` (default `4000`)
- `NETWATCH_DATA_DIR` (default `./data` for CLI mode; desktop mode sets this automatically)

Example:

```powershell
$env:MONITOR_INTERVAL_MS=10000
$env:HTTP_URL="https://cloudflare.com/cdn-cgi/trace"
npm start
```

## Notes

- Outages are recorded when state changes from `online/degraded` to `offline`, then closed when connectivity returns.
- A short warm-up period is normal after startup while first samples are collected.
