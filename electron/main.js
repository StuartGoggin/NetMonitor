"use strict";

const path = require("path");
const { app, BrowserWindow } = require("electron");

let mainWindow = null;
let backend = null;

function createWindow(port) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    autoHideMenuBar: true,
    title: "Network Watch",
    backgroundColor: "#f5f7fb",
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      devTools: true
    }
  });

  mainWindow.loadURL(`http://localhost:${port}`);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

async function start() {
  const dataDir = path.join(app.getPath("userData"), "data");
  process.env.NETWATCH_DATA_DIR = dataDir;

  const { startServer } = require("../src/server");
  backend = await startServer({
    port: Number(process.env.PORT || 4280),
    allowAutoPortShift: true
  });

  createWindow(backend.port);
}

app.whenReady().then(() => {
  start().catch((err) => {
    // eslint-disable-next-line no-console
    console.error("Failed to start Network Watch desktop app:", err);
    app.quit();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && backend) {
      createWindow(backend.port);
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", async (event) => {
  if (backend) {
    event.preventDefault();
    const current = backend;
    backend = null;
    await current.stop();
    app.quit();
  }
});
