"use strict";

const path = require("path");

const dataRoot = process.env.NETWATCH_DATA_DIR
  ? path.resolve(process.env.NETWATCH_DATA_DIR)
  : path.resolve(process.cwd(), "data");

const config = {
  port: Number(process.env.PORT || 4280),
  monitorIntervalMs: Number(process.env.MONITOR_INTERVAL_MS || 15000),
  sampleRetentionDays: Number(process.env.SAMPLE_RETENTION_DAYS || 14),
  outageRetentionDays: Number(process.env.OUTAGE_RETENTION_DAYS || 90),
  dataDir: dataRoot,
  sampleFile: path.resolve(dataRoot, "samples.jsonl"),
  outageFile: path.resolve(dataRoot, "outages.jsonl"),
  pingTargetsFile: path.resolve(dataRoot, "ping-targets.json"),
  defaultPingTargets: ["10.1.1.1", "10.1.1.101", "8.8.8.8"],
  checks: {
    dnsHost: process.env.DNS_HOST || "google.com",
    tcpHost: process.env.TCP_HOST || "1.1.1.1",
    tcpPort: Number(process.env.TCP_PORT || 53),
    httpUrl: process.env.HTTP_URL || "https://www.gstatic.com/generate_204",
    timeoutMs: Number(process.env.CHECK_TIMEOUT_MS || 4000)
  }
};

module.exports = { config };
