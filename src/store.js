import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class CredentialsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'credentials.json');
  }

  load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 1 && parsed.devicePrivateKey && parsed.devicePublicKey) {
        return parsed;
      }
    } catch {
      // missing or invalid
    }
    return null;
  }

  modifiedAt() {
    try {
      return fs.statSync(this.filePath).mtimeMs;
    } catch {
      return null;
    }
  }

  save(credentials) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(credentials, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // best effort on platforms without chmod
    }
    fs.renameSync(tmpPath, this.filePath);
  }

  clear() {
    try {
      fs.unlinkSync(this.filePath);
    } catch {
      // already gone
    }
  }
}

export function loadOrCreateApiKey(dataDir, envKey) {
  if (envKey && envKey.trim()) return envKey.trim();
  const filePath = path.join(dataDir, 'api-key.txt');
  try {
    const stored = fs.readFileSync(filePath, 'utf8').trim();
    if (stored) return stored;
  } catch {
    // create below
  }
  const key = `cs-sk-${crypto.randomUUID()}`;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(filePath, `${key}\n`, { encoding: 'utf8', mode: 0o600 });
  return key;
}

export function maskApiKey(apiKey) {
  const value = String(apiKey || '');
  if (!value) return '(empty)';
  if (value.length <= 14) return `${value.slice(0, 4)}…`;
  return `${value.slice(0, 10)}…${value.slice(-4)}`;
}