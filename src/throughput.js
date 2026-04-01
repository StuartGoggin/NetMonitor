"use strict";

const { execFile } = require("child_process");

function runPowerShell(command) {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
      { timeout: 3500, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr || error.message));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

async function collectAdapterBytes() {
  if (process.platform !== "win32") {
    return { unsupported: true, adapters: [], rxBytes: null, txBytes: null };
  }

  const command = [
    "$items = Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes",
    "$items | ConvertTo-Json -Compress"
  ].join("; ");

  const out = await runPowerShell(command);
  if (!out) {
    return { adapters: [], rxBytes: 0, txBytes: 0 };
  }

  let parsed = JSON.parse(out);
  if (!Array.isArray(parsed)) {
    parsed = [parsed];
  }

  const adapters = parsed
    .filter((row) => row && typeof row.Name === "string")
    .map((row) => ({
      name: row.Name,
      rxBytes: Number(row.ReceivedBytes || 0),
      txBytes: Number(row.SentBytes || 0)
    }));

  const rxBytes = adapters.reduce((sum, a) => sum + a.rxBytes, 0);
  const txBytes = adapters.reduce((sum, a) => sum + a.txBytes, 0);

  return { adapters, rxBytes, txBytes };
}

function rateFromDelta(now, prev) {
  if (!prev || !now || !Number.isFinite(now.rxBytes) || !Number.isFinite(now.txBytes)) {
    return null;
  }

  const elapsedSeconds = (now.timestampMs - prev.timestampMs) / 1000;
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
    return null;
  }

  const deltaRx = Math.max(0, now.rxBytes - prev.rxBytes);
  const deltaTx = Math.max(0, now.txBytes - prev.txBytes);

  const rxBps = deltaRx / elapsedSeconds;
  const txBps = deltaTx / elapsedSeconds;
  const totalBps = rxBps + txBps;

  return {
    rxBps,
    txBps,
    totalBps,
    intervalSeconds: elapsedSeconds,
    cumulative: {
      rxBytes: now.rxBytes,
      txBytes: now.txBytes
    }
  };
}

module.exports = {
  collectAdapterBytes,
  rateFromDelta
};
