"use strict";

const dns = require("dns").promises;
const net = require("net");
const http = require("http");
const https = require("https");
const { execFile } = require("child_process");

const { appendJsonl, ensureFile, pruneJsonl, readJsonFile, readJsonl, writeJsonFile } = require("./storage");
const { collectAdapterBytes, rateFromDelta } = require("./throughput");

function timed(label, fn) {
  const started = Date.now();
  return fn()
    .then((value) => ({
      ok: true,
      label,
      latencyMs: Date.now() - started,
      value
    }))
    .catch((error) => ({
      ok: false,
      label,
      latencyMs: Date.now() - started,
      error: error && error.message ? error.message : String(error)
    }));
}

function tcpProbe(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;

    const done = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(true);
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(null));
    socket.once("timeout", () => done(new Error("TCP timeout")));
    socket.once("error", (err) => done(err));

    socket.connect(port, host);
  });
}

function httpProbe(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "https:" ? https : http;

    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        method: "GET",
        path: parsed.pathname || "/",
        timeout: timeoutMs
      },
      (res) => {
        res.resume();
        if (res.statusCode >= 200 && res.statusCode < 500) {
          resolve({
            statusCode: res.statusCode
          });
        } else {
          reject(new Error(`HTTP status ${res.statusCode}`));
        }
      }
    );

    req.once("timeout", () => {
      req.destroy(new Error("HTTP timeout"));
    });
    req.once("error", reject);
    req.end();
  });
}

function diagnose(probes) {
  const dnsOk = probes.dns.ok;
  const tcpOk = probes.tcp.ok;
  const httpOk = probes.http.ok;

  if (dnsOk && tcpOk && httpOk) {
    return { state: "online", reason: "healthy" };
  }
  if (!dnsOk && tcpOk && httpOk) {
    return { state: "degraded", reason: "dns_failure" };
  }
  if (dnsOk && tcpOk && !httpOk) {
    return { state: "degraded", reason: "http_reachability_failure" };
  }
  if (dnsOk && !tcpOk && httpOk) {
    return { state: "degraded", reason: "tcp_path_blocked" };
  }
  if (!dnsOk && !tcpOk && !httpOk) {
    return { state: "offline", reason: "network_disconnected_or_gateway_unreachable" };
  }
  if (!dnsOk && !tcpOk && httpOk) {
    return { state: "degraded", reason: "dns_and_tcp_probe_failed" };
  }
  if (!dnsOk && tcpOk && !httpOk) {
    return { state: "degraded", reason: "dns_and_http_failed" };
  }
  return { state: "degraded", reason: "partial_connectivity_failure" };
}

function isValidIpv4(ip) {
  if (typeof ip !== "string") return false;
  const trimmed = ip.trim();
  const parts = trimmed.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255);
}

function sanitizePingTargets(targets) {
  if (!Array.isArray(targets)) {
    return [];
  }

  const dedup = new Set();
  for (const raw of targets) {
    const ip = typeof raw === "string" ? raw.trim() : "";
    if (isValidIpv4(ip)) {
      dedup.add(ip);
    }
  }
  return Array.from(dedup);
}

function loadPingTargets(config) {
  const stored = readJsonFile(config.pingTargetsFile, null);
  const fromFile = stored && Array.isArray(stored.targets) ? sanitizePingTargets(stored.targets) : [];
  if (fromFile.length) {
    return fromFile;
  }

  const defaults = sanitizePingTargets(config.defaultPingTargets || []);
  writeJsonFile(config.pingTargetsFile, { targets: defaults });
  return defaults;
}

function parsePingLatencyMs(text) {
  const match = String(text || "").match(/(?:time|tempo)[=<]?\s*(\d+(?:\.\d+)?)\s*ms/i);
  if (!match) {
    return null;
  }
  const val = Number(match[1]);
  return Number.isFinite(val) ? val : null;
}

function pingHost(ip, timeoutMs) {
  return new Promise((resolve, reject) => {
    const platform = process.platform;
    const args =
      platform === "win32"
        ? ["-n", "1", "-w", String(Math.max(1000, timeoutMs)), ip]
        : ["-c", "1", "-W", String(Math.max(1, Math.ceil(timeoutMs / 1000))), ip];

    execFile("ping", args, { timeout: timeoutMs + 1000 }, (err, stdout, stderr) => {
      const out = `${stdout || ""}\n${stderr || ""}`;
      if (err) {
        reject(new Error(out.trim() || "Ping failed"));
        return;
      }
      resolve({
        latencyMs: parsePingLatencyMs(out)
      });
    });
  });
}

function pingProbe(ip, timeoutMs) {
  return timed(`ping:${ip}`, () => pingHost(ip, timeoutMs)).then((result) => {
    const actualLatency = result.ok && result.value && Number.isFinite(result.value.latencyMs)
      ? result.value.latencyMs
      : result.latencyMs;
    return {
      ip,
      ok: result.ok,
      latencyMs: result.ok ? actualLatency : null,
      error: result.ok ? null : result.error
    };
  });
}

class NetworkMonitor {
  constructor(config) {
    this.config = config;
    this.timer = null;
    this.current = {
      state: "unknown",
      reason: "starting",
      changedAt: new Date().toISOString(),
      latestSample: null,
      outageActive: null
    };

    ensureFile(config.sampleFile);
    ensureFile(config.outageFile);
    ensureFile(config.pingTargetsFile);
    this.outages = readJsonl(config.outageFile);
    this.samples = readJsonl(config.sampleFile).slice(-2000);
    this.outageCounter = this.outages.length;
    this.lastBytesSnapshot = null;
    this.pingTargets = loadPingTargets(config);
  }

  async runCheck() {
    const { checks } = this.config;
    const timestamp = new Date().toISOString();

    const [dnsResult, tcpResult, httpResult, adapterSnapshot] = await Promise.all([
      timed("dns", () => dns.lookup(checks.dnsHost)),
      timed("tcp", () => tcpProbe(checks.tcpHost, checks.tcpPort, checks.timeoutMs)),
      timed("http", () => httpProbe(checks.httpUrl, checks.timeoutMs)),
      timed("throughput", () => collectAdapterBytes())
    ]);

    const pingResults = await Promise.all(this.pingTargets.map((ip) => pingProbe(ip, checks.timeoutMs)));

    const probes = {
      dns: dnsResult,
      tcp: tcpResult,
      http: httpResult
    };

    const diagnosis = diagnose(probes);
    const bytesNow =
      adapterSnapshot.ok && adapterSnapshot.value && !adapterSnapshot.value.unsupported
        ? {
            timestampMs: Date.now(),
            rxBytes: adapterSnapshot.value.rxBytes,
            txBytes: adapterSnapshot.value.txBytes
          }
        : null;

    const throughput = rateFromDelta(bytesNow, this.lastBytesSnapshot);
    if (bytesNow) {
      this.lastBytesSnapshot = bytesNow;
    }

    const sample = {
      timestamp,
      state: diagnosis.state,
      reason: diagnosis.reason,
      probes,
      pings: pingResults,
      throughput: throughput || null
    };

    appendJsonl(this.config.sampleFile, sample);
    this.samples.push(sample);
    if (this.samples.length > 5000) {
      this.samples = this.samples.slice(-5000);
    }

    this.transitionState(sample);
    this.pruneOldData();
  }

  transitionState(sample) {
    const prevState = this.current.state;
    const wasOnline = prevState === "online" || prevState === "degraded";
    const nowOnline = sample.state === "online" || sample.state === "degraded";

    if (wasOnline && !nowOnline && !this.current.outageActive) {
      this.current.outageActive = {
        id: `outage-${++this.outageCounter}`,
        startedAt: sample.timestamp,
        endedAt: null,
        durationSeconds: null,
        startReason: sample.reason,
        endReason: null,
        samples: [sample]
      };
    } else if (!wasOnline && !nowOnline && this.current.outageActive) {
      this.current.outageActive.samples.push(sample);
    } else if (!wasOnline && nowOnline && this.current.outageActive) {
      const outage = this.current.outageActive;
      outage.endedAt = sample.timestamp;
      outage.endReason = sample.reason;
      outage.durationSeconds = Math.max(
        1,
        Math.round((new Date(outage.endedAt) - new Date(outage.startedAt)) / 1000)
      );
      appendJsonl(this.config.outageFile, outage);
      this.outages.push(outage);
      this.current.outageActive = null;
    }

    const changed = prevState !== sample.state || this.current.reason !== sample.reason;
    if (changed) {
      this.current.changedAt = sample.timestamp;
    }

    this.current.state = sample.state;
    this.current.reason = sample.reason;
    this.current.latestSample = sample;
  }

  pruneOldData() {
    const now = Date.now();
    const sampleCutoffMs = this.config.sampleRetentionDays * 24 * 60 * 60 * 1000;
    const outageCutoffMs = this.config.outageRetentionDays * 24 * 60 * 60 * 1000;

    this.samples = this.samples.filter((s) => now - Date.parse(s.timestamp) <= sampleCutoffMs);
    this.outages = this.outages.filter((o) => now - Date.parse(o.startedAt) <= outageCutoffMs);

    pruneJsonl(this.config.sampleFile, (s) => now - Date.parse(s.timestamp) <= sampleCutoffMs);
    pruneJsonl(this.config.outageFile, (o) => now - Date.parse(o.startedAt) <= outageCutoffMs);
  }

  start() {
    if (this.timer) {
      return;
    }

    this.runCheck().catch(() => {});
    this.timer = setInterval(() => {
      this.runCheck().catch(() => {});
    }, this.config.monitorIntervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus() {
    return {
      ...this.current,
      monitorIntervalMs: this.config.monitorIntervalMs,
      pingTargets: this.pingTargets,
      checks: this.config.checks
    };
  }

  getPingTargets() {
    return {
      targets: this.pingTargets
    };
  }

  setPingTargets(targets) {
    const cleaned = sanitizePingTargets(targets);
    this.pingTargets = cleaned;
    writeJsonFile(this.config.pingTargetsFile, { targets: cleaned });
    return this.getPingTargets();
  }

  addPingTarget(ip) {
    if (!isValidIpv4(ip)) {
      throw new Error("Invalid IPv4 address");
    }
    const next = Array.from(new Set([...this.pingTargets, ip.trim()]));
    return this.setPingTargets(next);
  }

  removePingTarget(ip) {
    const trimmed = String(ip || "").trim();
    const next = this.pingTargets.filter((target) => target !== trimmed);
    return this.setPingTargets(next);
  }

  getHistory(hours = 24) {
    const cutoff = Date.now() - hours * 60 * 60 * 1000;
    const samples = this.samples.filter((s) => Date.parse(s.timestamp) >= cutoff);
    const outages = this.outages.filter((o) => Date.parse(o.startedAt) >= cutoff);
    return { samples, outages };
  }

  getStats(hours = 24) {
    const { samples, outages } = this.getHistory(hours);
    const total = samples.length || 1;
    const offline = samples.filter((s) => s.state === "offline").length;
    const degraded = samples.filter((s) => s.state === "degraded").length;
    const online = samples.filter((s) => s.state === "online").length;
    const uptimePct = Number((((online + degraded) / total) * 100).toFixed(2));

    const reasonCounts = {};
    for (const s of samples) {
      reasonCounts[s.reason] = (reasonCounts[s.reason] || 0) + 1;
    }

    const throughputSamples = samples
      .map((s) => s.throughput)
      .filter((t) => t && Number.isFinite(t.totalBps));
    const avgTotalBps = throughputSamples.length
      ? throughputSamples.reduce((sum, t) => sum + t.totalBps, 0) / throughputSamples.length
      : 0;
    const peakTotalBps = throughputSamples.length
      ? Math.max(...throughputSamples.map((t) => t.totalBps))
      : 0;

    return {
      hours,
      sampleCount: samples.length,
      outageCount: outages.length,
      uptimePct,
      stateBreakdown: { online, degraded, offline },
      reasonCounts,
      throughput: {
        sampleCount: throughputSamples.length,
        avgTotalBps,
        peakTotalBps
      }
    };
  }
}

module.exports = { NetworkMonitor };
