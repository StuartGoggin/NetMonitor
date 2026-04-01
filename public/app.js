let latestHistory = { samples: [], outages: [] };
let latestStats = { throughput: {} };

async function getJson(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return res.json();
}

function fmtTime(iso) {
  if (!iso) return "-";
  return new Date(iso).toLocaleString();
}

function fmtDuration(seconds) {
  if (!seconds && seconds !== 0) return "-";
  const mins = Math.floor(seconds / 60);
  if (mins < 1) return `${seconds}s`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 1) return `${mins}m`;
  return `${hrs}h ${mins % 60}m`;
}

function badge(state) {
  const cls = state === "online" ? "online" : state === "offline" ? "offline" : "degraded";
  return `<span class="badge ${cls}">${state}</span>`;
}

function probeCell(probe) {
  if (!probe) return "-";
  if (probe.ok) return `OK (${probe.latencyMs}ms)`;
  return `Fail (${probe.latencyMs}ms)`;
}

function fmtRate(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec)) return "-";
  const bits = bytesPerSec * 8;
  if (bits >= 1e9) return `${(bits / 1e9).toFixed(2)} Gbps`;
  if (bits >= 1e6) return `${(bits / 1e6).toFixed(2)} Mbps`;
  if (bits >= 1e3) return `${(bits / 1e3).toFixed(1)} Kbps`;
  return `${bits.toFixed(0)} bps`;
}

function renderOutages(outages) {
  const tbody = document.querySelector("#outageTable tbody");
  tbody.innerHTML = "";
  if (!outages.length) {
    tbody.innerHTML = '<tr><td colspan="5">No completed outages in selected window.</td></tr>';
    return;
  }

  outages
    .slice()
    .reverse()
    .forEach((o) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${fmtTime(o.startedAt)}</td>
        <td>${fmtTime(o.endedAt)}</td>
        <td>${fmtDuration(o.durationSeconds)}</td>
        <td>${o.startReason || "-"}</td>
        <td>${o.endReason || "-"}</td>
      `;
      tbody.appendChild(tr);
    });
}

function renderSamples(samples) {
  const tbody = document.querySelector("#samplesTable tbody");
  tbody.innerHTML = "";
  const recent = samples.slice(-25).reverse();
  if (!recent.length) {
    tbody.innerHTML = '<tr><td colspan="6">No samples yet.</td></tr>';
    return;
  }

  recent.forEach((s) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${fmtTime(s.timestamp)}</td>
      <td>${badge(s.state)}</td>
      <td>${s.reason}</td>
      <td>${probeCell(s.probes?.dns)}</td>
      <td>${probeCell(s.probes?.tcp)}</td>
      <td>${probeCell(s.probes?.http)}</td>
    `;
    tbody.appendChild(tr);
  });
}

function pointsToPath(points) {
  if (!points.length) return "";
  return points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
}

function buildChartSeries(samples, metric) {
  const usable = samples.filter((s) => s.throughput && Number.isFinite(s.throughput.totalBps));
  const toValue = (s) => {
    if (metric === "rx") return s.throughput.rxBps;
    if (metric === "tx") return s.throughput.txBps;
    return s.throughput.totalBps;
  };

  return usable.map((s) => ({
    timestamp: s.timestamp,
    state: s.state,
    selected: toValue(s),
    total: s.throughput.totalBps,
    rx: s.throughput.rxBps,
    tx: s.throughput.txBps
  }));
}

function renderThroughputGraph(samples, stats) {
  const metric = document.getElementById("throughputMetric").value;
  const data = buildChartSeries(samples, metric);
  const tooltip = document.getElementById("chartTooltip");

  document.getElementById("throughputSamples").textContent = String(stats?.throughput?.sampleCount || 0);
  document.getElementById("avgThroughput").textContent = fmtRate(stats?.throughput?.avgTotalBps || 0);
  document.getElementById("peakThroughput").textContent = fmtRate(stats?.throughput?.peakTotalBps || 0);
  document.getElementById("latestThroughput").textContent = data.length
    ? fmtRate(data[data.length - 1].selected)
    : "-";

  const area = document.getElementById("throughputArea");
  const line = document.getElementById("throughputLine");
  const line2 = document.getElementById("throughputLine2");
  const cursorLine = document.getElementById("cursorLine");
  const cursorDot = document.getElementById("cursorDot");
  const cursorDot2 = document.getElementById("cursorDot2");
  const svg = document.getElementById("throughputSvg");

  if (!data.length) {
    area.setAttribute("d", "");
    line.setAttribute("d", "");
    line2.setAttribute("d", "");
    tooltip.textContent = "Waiting for throughput samples. The first one appears after two checks.";
    svg.onmousemove = null;
    svg.onmouseleave = null;
    return;
  }

  const width = 1000;
  const height = 280;
  const pad = 18;
  const maxVal = Math.max(1, ...data.map((d) => Math.max(d.selected, d.total)));
  const count = data.length;
  const xFor = (idx) => (count === 1 ? width / 2 : (idx * (width - pad * 2)) / (count - 1) + pad);
  const yFor = (v) => height - pad - (v / maxVal) * (height - pad * 2);

  const pointsSelected = data.map((d, i) => ({ x: xFor(i), y: yFor(d.selected) }));
  const pointsTotal = data.map((d, i) => ({ x: xFor(i), y: yFor(d.total) }));

  const linePath = pointsToPath(pointsSelected);
  const totalPath = pointsToPath(pointsTotal);
  const areaPath = `${linePath} L ${pointsSelected[pointsSelected.length - 1].x},${height - pad} L ${
    pointsSelected[0].x
  },${height - pad} Z`;

  area.setAttribute("d", areaPath);
  line.setAttribute("d", linePath);
  line2.setAttribute("d", totalPath);

  const nearestIndex = (mouseX) => {
    let closest = 0;
    let minDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < pointsSelected.length; i += 1) {
      const dist = Math.abs(pointsSelected[i].x - mouseX);
      if (dist < minDist) {
        minDist = dist;
        closest = i;
      }
    }
    return closest;
  };

  svg.onmousemove = (ev) => {
    const rect = svg.getBoundingClientRect();
    const mouseX = ((ev.clientX - rect.left) / rect.width) * width;
    const i = nearestIndex(mouseX);
    const p = pointsSelected[i];
    const p2 = pointsTotal[i];
    const row = data[i];

    cursorLine.setAttribute("x1", String(p.x));
    cursorLine.setAttribute("x2", String(p.x));
    cursorLine.setAttribute("visibility", "visible");
    cursorDot.setAttribute("cx", String(p.x));
    cursorDot.setAttribute("cy", String(p.y));
    cursorDot.setAttribute("visibility", "visible");
    cursorDot2.setAttribute("cx", String(p2.x));
    cursorDot2.setAttribute("cy", String(p2.y));
    cursorDot2.setAttribute("visibility", "visible");

    tooltip.textContent = `${fmtTime(row.timestamp)} | ${row.state.toUpperCase()} | ${metric.toUpperCase()}: ${fmtRate(
      row.selected
    )} | TOTAL: ${fmtRate(row.total)} | RX: ${fmtRate(row.rx)} | TX: ${fmtRate(row.tx)}`;
  };

  svg.onmouseleave = () => {
    cursorLine.setAttribute("visibility", "hidden");
    cursorDot.setAttribute("visibility", "hidden");
    cursorDot2.setAttribute("visibility", "hidden");
    tooltip.textContent = "Hover the graph to inspect each sample.";
  };
}

async function refresh() {
  const hours = Number(document.getElementById("hours").value || 24);
  const [status, stats, history] = await Promise.all([
    getJson("/api/status"),
    getJson(`/api/stats?hours=${hours}`),
    getJson(`/api/history?hours=${hours}`)
  ]);

  latestHistory = history;
  latestStats = stats;

  document.getElementById("state").innerHTML = badge(status.state || "unknown");
  document.getElementById("reason").textContent = status.reason || "-";
  document.getElementById("uptime").textContent = `${stats.uptimePct}%`;
  document.getElementById("outages").textContent = String(stats.outageCount);
  document.getElementById("samples").textContent = String(stats.sampleCount);

  renderOutages(history.outages || []);
  renderSamples(history.samples || []);
  renderThroughputGraph(history.samples || [], stats);
}

document.getElementById("hours").addEventListener("change", () => {
  refresh().catch(console.error);
});

document.getElementById("throughputMetric").addEventListener("change", () => {
  renderThroughputGraph(latestHistory.samples || [], latestStats);
});

refresh().catch(console.error);
setInterval(() => refresh().catch(console.error), 15000);
