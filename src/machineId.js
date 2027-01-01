import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function readFirstFile(paths) {
  for (const filePath of paths) {
    try {
      const value = fs.readFileSync(filePath, 'utf8').trim();
      if (value) return value;
    } catch {
      // ignore and try the next location
    }
  }
  return null;
}

function readWindowsMachineGuid() {
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true }
    );
    const match = output.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{32,40})/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function isValidMachineId(value) {
  const normalized = String(value).trim().toLowerCase().replaceAll('-', '');
  return /^[0-9a-f]{32}$/.test(normalized) && !/^(?:0+|f+)$/.test(normalized);
}

/**
 * Resolve a stable machine id for this deployment.
 *
 * - CHERRY_MACHINE_ID wins when provided.
 * - Windows: the same registry MachineGuid Cherry Studio reads.
 * - Linux: /var/lib/dbus/machine-id or /etc/machine-id.
 * - Otherwise (e.g. a container without /etc/machine-id): a random UUID persisted in the data dir.
 *
 * The resulting machine code only has to stay stable across restarts of this deployment.
 */
export function resolveMachineId(dataDir) {
  const fromEnv = process.env.CHERRY_MACHINE_ID;
  if (fromEnv && isValidMachineId(fromEnv)) return fromEnv.trim().toLowerCase();

  let candidate = null;
  if (process.platform === 'win32') {
    candidate = readWindowsMachineGuid();
  } else if (process.platform === 'linux') {
    candidate = readFirstFile(['/var/lib/dbus/machine-id', '/etc/machine-id']);
  }
  if (candidate && isValidMachineId(candidate)) return candidate.trim().toLowerCase();

  const fallbackFile = path.join(dataDir, 'machine-id');
  try {
    const stored = fs.readFileSync(fallbackFile, 'utf8').trim();
    if (isValidMachineId(stored)) return stored.toLowerCase();
  } catch {
    // not created yet
  }
  const generated = crypto.randomUUID();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(fallbackFile, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return generated;
}
