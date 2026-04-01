"use strict";

const dns = require("dns").promises;
const net = require("net");
const http = require("http");
const https = require("https");

const { appendJsonl, ensureFile, pruneJsonl, readJsonl } = require("./storage");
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
    this.outages = readJsonl(config.outageFile);
    this.samples = readJsonl(config.sampleFile).slice(-2000);
    this.outageCounter = this.outages.length;
    this.lastBytesSnapshot = null;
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
      checks: this.config.checks
    };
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
