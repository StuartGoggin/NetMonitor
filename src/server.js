"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");

const { config } = require("./config");
const { NetworkMonitor } = require("./monitor");

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".js"
          ? "text/javascript; charset=utf-8"
          : ext === ".css"
            ? "text/css; charset=utf-8"
            : "text/plain; charset=utf-8";

    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
}

function parseHours(urlObj) {
  const hours = Number(urlObj.searchParams.get("hours") || 24);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90) {
    return 24;
  }
  return hours;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error("Request body too large"));
      }
    });

    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON payload"));
      }
    });

    req.on("error", reject);
  });
}

function createRequestHandler(monitor, publicDir) {
  return async (req, res) => {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);

    if (urlObj.pathname === "/api/status") {
      sendJson(res, 200, monitor.getStatus());
      return;
    }

    if (urlObj.pathname === "/api/history") {
      const hours = parseHours(urlObj);
      sendJson(res, 200, monitor.getHistory(hours));
      return;
    }

    if (urlObj.pathname === "/api/stats") {
      const hours = parseHours(urlObj);
      sendJson(res, 200, monitor.getStats(hours));
      return;
    }

    if (urlObj.pathname === "/api/ping-targets") {
      try {
        if (req.method === "GET") {
          sendJson(res, 200, monitor.getPingTargets());
          return;
        }

        if (req.method === "PUT") {
          const payload = await readJsonBody(req);
          sendJson(res, 200, monitor.setPingTargets(payload.targets));
          return;
        }

        if (req.method === "POST") {
          const payload = await readJsonBody(req);
          sendJson(res, 201, monitor.addPingTarget(payload.ip));
          return;
        }

        if (req.method === "DELETE") {
          const ip = urlObj.searchParams.get("ip") || "";
          sendJson(res, 200, monitor.removePingTarget(ip));
          return;
        }

        sendJson(res, 405, { error: "Method not allowed" });
      } catch (err) {
        sendJson(res, 400, { error: err && err.message ? err.message : "Bad request" });
      }
      return;
    }

    if (urlObj.pathname === "/" || urlObj.pathname === "/index.html") {
      sendFile(res, path.resolve(publicDir, "index.html"));
      return;
    }

    if (urlObj.pathname === "/app.js") {
      sendFile(res, path.resolve(publicDir, "app.js"));
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };
}

function startServer(options = {}) {
  const basePort = Number(options.port || config.port);
  const allowAutoPortShift =
    typeof options.allowAutoPortShift === "boolean" ? options.allowAutoPortShift : !process.env.PORT;
  const maxAttempts = Number(options.maxAttempts || 20);
  const logger = options.logger || ((line) => process.stdout.write(`${line}\n`));
  const errorLogger = options.errorLogger || ((line) => process.stderr.write(`${line}\n`));
  const publicDir = options.publicDir || path.resolve(__dirname, "..", "public");

  const monitor = new NetworkMonitor(config);
  monitor.start();

  let resolved = false;

  return new Promise((resolve, reject) => {
    const attempt = (port, tries) => {
      const server = http.createServer(createRequestHandler(monitor, publicDir));

      server.once("error", (err) => {
        if (err && err.code === "EADDRINUSE" && allowAutoPortShift && tries < maxAttempts) {
          logger(`Port ${port} is in use, trying ${port + 1}...`);
          attempt(port + 1, tries + 1);
          return;
        }

        monitor.stop();
        if (err && err.code === "EADDRINUSE") {
          reject(
            new Error(
              `Port ${port} is already in use. Set PORT to a free port (for example: PORT=4290) or stop the process using it.`
            )
          );
          return;
        }
        reject(err);
      });

      server.listen(port, () => {
        if (resolved) return;
        resolved = true;

        logger(`Network Watch running at http://localhost:${port}`);
        if (port !== basePort) {
          logger(`Requested default port ${basePort} was busy. Auto-selected ${port}.`);
        }

        resolve({
          port,
          server,
          monitor,
          stop: () =>
            new Promise((stopResolve) => {
              monitor.stop();
              server.close(() => stopResolve());
            })
        });
      });
    };

    attempt(basePort, 1);
  }).catch((err) => {
    errorLogger(`Server start failed: ${err && err.message ? err.message : String(err)}`);
    throw err;
  });
}

if (require.main === module) {
  let running = null;
  startServer()
    .then((instance) => {
      running = instance;
    })
    .catch(() => {
      process.exit(1);
    });

  process.on("SIGINT", async () => {
    if (running) {
      await running.stop();
    }
    process.exit(0);
  });
}

module.exports = {
  startServer
};
