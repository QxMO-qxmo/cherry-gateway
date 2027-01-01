import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(rootDir, 'src', 'index.js');

function runCli(args, env, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args.join(' ')}\n${stderr}`));
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.end();
  });
}

test('CLI apikey, status, models, logout run without reference errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { CHERRY_GATEWAY_DATA_DIR: dir, CHERRY_GATEWAY_LOG: 'error' };

  const apikey = await runCli(['apikey'], env);
  assert.equal(apikey.code, 0, apikey.stderr);
  assert.match(apikey.stdout.trim(), /^cs-sk-/);

  const status = await runCli(['status'], env);
  assert.equal(status.code, 1);
  assert.ok(!status.stderr.includes('ReferenceError'), status.stderr);

  const models = await runCli(['models'], env);
  assert.equal(models.code, 1);
  assert.ok(!models.stderr.includes('ReferenceError'), models.stderr);

  const logout = await runCli(['logout'], env);
  assert.equal(logout.code, 0, logout.stderr);
});

test('CLI serve boots with masked API key log, serves /healthz and /admin, and stops cleanly', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-serve-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const child = spawn(process.execPath, [entry, 'serve'], {
    env: {
      ...process.env,
      CHERRY_GATEWAY_DATA_DIR: dir,
      CHERRY_GATEWAY_HOST: '127.0.0.1',
      CHERRY_GATEWAY_PORT: '0',
      CHERRY_GATEWAY_LOG: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', (c) => { stderr += c.toString(); });

  const { port, fullKey } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not start. stdout=${stdout} stderr=${stderr}`)), 8000);
    const check = () => {
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/v1/);
      const k = stdout.match(/API Key: (\S+)/);
      if (m && k && stdout.includes('Web 管理页')) {
        clearTimeout(timer);
        resolve({ port: Number(m[1]), maskedLine: k[1] });
      }
    };
    child.stdout.on('data', check);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`serve exited early (${code}). stdout=${stdout} stderr=${stderr}`));
    });
  }).then(async ({ port }) => {
    const keyRes = await runCli(['apikey'], { CHERRY_GATEWAY_DATA_DIR: dir });
    const fullKey = keyRes.stdout.trim();
    assert.ok(fullKey.startsWith('cs-sk-'));
    const masked = `${fullKey.slice(0, 10)}\u2026${fullKey.slice(-4)}`;
    assert.ok(stdout.includes(`API Key: ${masked}`), `expected masked key in log, got: ${stdout}`);
    assert.ok(!stdout.includes(fullKey), 'full API key must not appear in default startup log');
    return { port, fullKey };
  });

  assert.ok(port > 0, 'port 0 should assign an ephemeral port, not default 23333');

  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const admin = await fetch(`http://127.0.0.1:${port}/admin`);
  assert.equal(admin.status, 200);
  assert.match(admin.headers.get('content-security-policy') || '', /default-src 'none'/);
  const adminHtml = await admin.text();
  assert.ok(!adminHtml.includes(fullKey));

  const modelsUnauthorized = await fetch(`http://127.0.0.1:${port}/v1/models`);
  assert.equal(modelsUnauthorized.status, 401);

  const exitResult = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, 6000);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
    child.kill('SIGTERM');
  });
  assert.notEqual(exitResult, 'timeout');
  if (process.platform === 'win32') {
    assert.ok(exitResult.signal === 'SIGTERM' || exitResult.code === 0, JSON.stringify(exitResult));
  } else {
    assert.equal(exitResult.code, 0);
  }
});