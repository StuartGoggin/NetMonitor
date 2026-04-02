"use strict";

const fs = require("fs");
const path = require("path");

function ensureFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, "", "utf8");
  }
}

function appendJsonl(filePath, payload) {
  ensureFile(filePath);
  fs.appendFileSync(filePath, `${JSON.stringify(payload)}\n`, "utf8");
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const text = fs.readFileSync(filePath, "utf8");
  if (!text.trim()) {
    return [];
  }

  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function pruneJsonl(filePath, keepPredicate) {
  const records = readJsonl(filePath).filter(keepPredicate);
  const next = records.map((row) => JSON.stringify(row)).join("\n");
  fs.writeFileSync(filePath, next ? `${next}\n` : "", "utf8");
}

function readJsonFile(filePath, fallbackValue) {
  if (!fs.existsSync(filePath)) {
    return fallbackValue;
  }

  try {
    const text = fs.readFileSync(filePath, "utf8").trim();
    if (!text) {
      return fallbackValue;
    }
    return JSON.parse(text);
  } catch {
    return fallbackValue;
  }
}

function writeJsonFile(filePath, payload) {
  ensureFile(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

module.exports = {
  appendJsonl,
  ensureFile,
  pruneJsonl,
  readJsonFile,
  readJsonl,
  writeJsonFile
};
