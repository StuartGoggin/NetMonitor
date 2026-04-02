let latestHistory = { samples: [], outages: [] };
let latestStats = { throughput: {} };
const hiddenTraceIds = new Set();

async function requestJson(path, options = {}) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return res.json();
}

async function getJson(path) {
  return requestJson(path);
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

function pingCell(ping) {
  if (!ping) return "-";
  if (!ping.ok) return "Fail";
  if (Number.isFinite(ping.latencyMs)) return `${ping.latencyMs}ms`;
  return "OK";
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

function renderPingTargets(targets) {
  const tbody = document.querySelector("#pingTargetsTable tbody");
  tbody.innerHTML = "";

  if (!targets.length) {
    tbody.innerHTML = '<tr><td colspan="2">No IP targets configured.</td></tr>';
    return;
  }

  targets.forEach((ip) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${ip}</td>
      <td><button class="remove-target" data-ip="${ip}">Remove</button></td>
    `;
    tbody.appendChild(tr);
  });
}

function renderLatestPings(status) {
  const tbody = document.querySelector("#pingResultsTable tbody");
  const latest = status?.latestSample?.pings || [];
  tbody.innerHTML = "";

  if (!latest.length) {
    tbody.innerHTML = '<tr><td colspan="3">No ping samples yet.</td></tr>';
    return;
  }

  latest.forEach((p) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${p.ip}</td>
      <td>${p.ok ? "Reachable" : "Unreachable"}</td>
      <td>${pingCell(p)}</td>
    `;
    tbody.appendChild(tr);
  });
}

function pointsToPath(points) {
  if (!points.length) return "";
  return points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
}

function pointsToSegmentedPath(points) {
  if (!points.length) return "";
  let path = "";
  let penDown = false;

  for (const p of points) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      penDown = false;
      continue;
    }
    path += `${penDown ? "L" : "M"}${p.x},${p.y} `;
    penDown = true;
  }

  return path.trim();
}

function pingColor(index) {
  const palette = ["#ef4444", "#8b5cf6", "#f59e0b", "#10b981", "#ec4899", "#06b6d4"];
  return palette[index % palette.length];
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
    tx: s.throughput.txBps,
    pings: Array.isArray(s.pings) ? s.pings : []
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
  const baselineGroup = document.getElementById("baselineGroup");
  const pingTraceGroup = document.getElementById("pingTraceGroup");
  const pingFlagGroup = document.getElementById("pingFlagGroup");
  const traceToggleItems = document.getElementById("traceToggleItems");
  const svg = document.getElementById("throughputSvg");

  if (!data.length) {
    area.setAttribute("d", "");
    line.setAttribute("d", "");
    line2.setAttribute("d", "");
    baselineGroup.innerHTML = "";
    pingTraceGroup.innerHTML = "";
    pingFlagGroup.innerHTML = "";
    traceToggleItems.innerHTML = "";
    tooltip.textContent = "Waiting for throughput samples. The first one appears after two checks.";
    svg.onmousemove = null;
    svg.onmouseleave = null;
    return;
  }

  const width = 1000;
  const padX = 18;
  const padTop = 14;
  const padBottom = 18;
  const bandGap = 8;
  const bandHeight = 38;
  const count = data.length;
  const xFor = (idx) => (count === 1 ? width / 2 : (idx * (width - padX * 2)) / (count - 1) + padX);

  const pingIps = Array.from(new Set(data.flatMap((s) => s.pings.map((p) => p.ip))));
  const traceDefs = [
    {
      id: "throughput-selected",
      label: `${metric.toUpperCase()} throughput`,
      color: "#0f5fcf",
      getValue: (row) => row.selected,
      isNoResponse: () => false
    },
    {
      id: "throughput-total",
      label: "TOTAL throughput",
      color: "#16a34a",
      getValue: (row) => row.total,
      isNoResponse: () => false
    },
    ...pingIps.map((ip, idx) => ({
      id: `ping-${ip}`,
      label: `PING ${ip}`,
      color: pingColor(idx),
      getValue: (row) => {
        const ping = row.pings.find((p) => p.ip === ip);
        return ping && ping.ok && Number.isFinite(ping.latencyMs) ? ping.latencyMs : null;
      },
      isNoResponse: (row) => {
        const ping = row.pings.find((p) => p.ip === ip);
        return Boolean(ping) && !ping.ok;
      }
    }))
  ];

  const visibleTraceDefs = traceDefs.filter((trace) => !hiddenTraceIds.has(trace.id));

  const effectiveTraces = visibleTraceDefs.length ? visibleTraceDefs : traceDefs.slice(0, 1);
  const chartHeight =
    padTop +
    padBottom +
    effectiveTraces.length * bandHeight +
    Math.max(0, effectiveTraces.length - 1) * bandGap;
  svg.setAttribute("viewBox", `0 0 ${width} ${chartHeight}`);
  svg.style.height = `${Math.max(280, chartHeight)}px`;
  cursorLine.setAttribute("y1", String(padTop));
  cursorLine.setAttribute("y2", String(chartHeight - padBottom));

  const bands = effectiveTraces.map((trace, index) => {
    const top = padTop + index * (bandHeight + bandGap);
    const bottom = top + bandHeight;
    const baselineY = bottom - 4;
    const maxVal = Math.max(
      1,
      ...data.map((row) => {
        const v = trace.getValue(row);
        return Number.isFinite(v) ? v : 0;
      })
    );
    return {
      trace,
      top,
      bottom,
      baselineY,
      maxVal,
      yFor(value) {
        const usable = bandHeight - 10;
        return baselineY - (value / maxVal) * usable;
      }
    };
  });

  const throughputBand = bands[0];
  const throughputSelectedBand = bands.find((b) => b.trace.id === "throughput-selected");
  const throughputTotalBand = bands.find((b) => b.trace.id === "throughput-total");
  const pointsSelected = throughputSelectedBand
    ? data.map((d, i) => ({ x: xFor(i), y: throughputSelectedBand.yFor(d.selected) }))
    : [];
  const pointsTotal = throughputTotalBand
    ? data.map((d, i) => ({ x: xFor(i), y: throughputTotalBand.yFor(d.total) }))
    : [];

  area.setAttribute("d", "");
  line.setAttribute("d", pointsSelected.length ? pointsToPath(pointsSelected) : "");
  line2.setAttribute("d", pointsTotal.length ? pointsToPath(pointsTotal) : "");

  baselineGroup.innerHTML = "";
  pingTraceGroup.innerHTML = "";
  pingFlagGroup.innerHTML = "";
  traceToggleItems.innerHTML = "";

  bands.forEach((band) => {
    const base = document.createElementNS("http://www.w3.org/2000/svg", "line");
    base.setAttribute("x1", String(padX));
    base.setAttribute("x2", String(width - padX));
    base.setAttribute("y1", String(band.baselineY));
    base.setAttribute("y2", String(band.baselineY));
    base.setAttribute("stroke", "#d4deec");
    base.setAttribute("stroke-width", "1");
    baselineGroup.appendChild(base);

    const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
    label.setAttribute("x", "6");
    label.setAttribute("y", String(band.top + 10));
    label.setAttribute("fill", "#667693");
    label.setAttribute("font-size", "9");
    label.textContent = band.trace.label;
    baselineGroup.appendChild(label);
  });

  bands.filter((b) => b.trace.id.startsWith("ping-")).forEach((band) => {
    const points = data.map((row, i) => {
      const value = band.trace.getValue(row);
      if (!Number.isFinite(value)) {
        return null;
      }
      return { x: xFor(i), y: band.yFor(value) };
    });

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pointsToSegmentedPath(points));
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", band.trace.color);
    path.setAttribute("stroke-width", "1.6");
    path.setAttribute("stroke-opacity", "0.9");
    pingTraceGroup.appendChild(path);

    data.forEach((row, i) => {
      if (!band.trace.isNoResponse(row)) {
        return;
      }
      const x = xFor(i);
      const y = band.top + 4;
      const flag = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
      flag.setAttribute("points", `${x},${y} ${x - 4},${y + 7} ${x + 4},${y + 7}`);
      flag.setAttribute("fill", band.trace.color);
      flag.setAttribute("stroke", "#ffffff");
      flag.setAttribute("stroke-width", "0.8");
      pingFlagGroup.appendChild(flag);
    });

    const item = document.createElement("span");
    item.className = "trace-toggle";
    item.dataset.traceId = band.trace.id;
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.dataset.traceId = band.trace.id;
    item.appendChild(checkbox);
    const dot = document.createElement("span");
    dot.className = "legend-dot";
    dot.style.background = band.trace.color;
    item.appendChild(dot);
    item.append(document.createTextNode(band.trace.label));
    traceToggleItems.appendChild(item);
  });

  [
    { id: "throughput-selected", label: `${metric.toUpperCase()} throughput`, color: "#0f5fcf" },
    { id: "throughput-total", label: "TOTAL throughput", color: "#16a34a" }
  ].forEach((trace) => {
    const item = document.createElement("span");
    item.className = "trace-toggle";
    item.dataset.traceId = trace.id;
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = !hiddenTraceIds.has(trace.id);
    checkbox.dataset.traceId = trace.id;
    item.appendChild(checkbox);
    const dot = document.createElement("span");
    dot.className = "legend-dot";
    dot.style.background = trace.color;
    item.appendChild(dot);
    item.append(document.createTextNode(trace.label));
    traceToggleItems.prepend(item);
  });

  traceDefs
    .filter((trace) => trace.id.startsWith("ping-"))
    .forEach((trace) => {
      if (document.querySelector(`.trace-toggle[data-trace-id="${trace.id}"]`)) {
        return;
      }
      const item = document.createElement("span");
      item.className = "trace-toggle";
      item.dataset.traceId = trace.id;
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = !hiddenTraceIds.has(trace.id);
      checkbox.dataset.traceId = trace.id;
      item.appendChild(checkbox);
      const dot = document.createElement("span");
      dot.className = "legend-dot";
      dot.style.background = trace.color;
      item.appendChild(dot);
      item.append(document.createTextNode(trace.label));
      traceToggleItems.appendChild(item);
    });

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
    const p = pointsSelected[i] || null;
    const p2 = pointsTotal[i] || null;
    const row = data[i];
    const source = data[i] || {};
    const pingBits = pingIps.map((ip) => {
      const result = (source.pings || []).find((p) => p.ip === ip);
      if (!result) return `${ip}: -`;
      if (!result.ok) return `${ip}: NR`;
      return `${ip}: ${Number.isFinite(result.latencyMs) ? `${result.latencyMs}ms` : "OK"}`;
    });

    cursorLine.setAttribute("x1", String(p.x));
    cursorLine.setAttribute("x2", String(p.x));
    cursorLine.setAttribute("visibility", "visible");
    if (p) {
      cursorDot.setAttribute("cx", String(p.x));
      cursorDot.setAttribute("cy", String(p.y));
      cursorDot.setAttribute("visibility", "visible");
    } else {
      cursorDot.setAttribute("visibility", "hidden");
    }
    if (p2) {
      cursorDot2.setAttribute("cx", String(p2.x));
      cursorDot2.setAttribute("cy", String(p2.y));
      cursorDot2.setAttribute("visibility", "visible");
    } else {
      cursorDot2.setAttribute("visibility", "hidden");
    }

    tooltip.textContent = `${fmtTime(row.timestamp)} | ${row.state.toUpperCase()} | ${metric.toUpperCase()}: ${fmtRate(
      row.selected
    )} | TOTAL: ${fmtRate(row.total)} | RX: ${fmtRate(row.rx)} | TX: ${fmtRate(row.tx)} | PING: ${pingBits.join(
      " ; "
    )}`;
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

  renderPingTargets(status.pingTargets || []);
  renderLatestPings(status);
  renderOutages(history.outages || []);
  renderSamples(history.samples || []);
  renderThroughputGraph(history.samples || [], stats);
}

async function addPingTarget() {
  const input = document.getElementById("pingIpInput");
  const ip = (input.value || "").trim();
  if (!ip) {
    return;
  }

  try {
    await requestJson("/api/ping-targets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip })
    });
    input.value = "";
    await refresh();
  } catch (err) {
    alert(`Unable to add IP: ${err.message}`);
  }
}

async function removePingTarget(ip) {
  try {
    await requestJson(`/api/ping-targets?ip=${encodeURIComponent(ip)}`, {
      method: "DELETE"
    });
    await refresh();
  } catch (err) {
    alert(`Unable to remove IP: ${err.message}`);
  }
}

document.getElementById("hours").addEventListener("change", () => {
  refresh().catch(console.error);
});

document.getElementById("throughputMetric").addEventListener("change", () => {
  renderThroughputGraph(latestHistory.samples || [], latestStats);
});

document.getElementById("traceToggleItems").addEventListener("change", (ev) => {
  const target = ev.target;
  if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") {
    return;
  }

  const traceId = target.dataset.traceId;
  if (!traceId) {
    return;
  }

  if (target.checked) {
    hiddenTraceIds.delete(traceId);
  } else {
    hiddenTraceIds.add(traceId);
  }

  renderThroughputGraph(latestHistory.samples || [], latestStats);
});

document.getElementById("addPingBtn").addEventListener("click", () => {
  addPingTarget().catch(console.error);
});

document.getElementById("pingIpInput").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    addPingTarget().catch(console.error);
  }
});

document.querySelector("#pingTargetsTable tbody").addEventListener("click", (ev) => {
  const btn = ev.target.closest("button.remove-target");
  if (!btn) {
    return;
  }
  removePingTarget(btn.dataset.ip).catch(console.error);
});

refresh().catch(console.error);
setInterval(() => refresh().catch(console.error), 15000);
