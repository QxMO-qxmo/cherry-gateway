import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CherryCloudClient, RefreshError, SessionRequiredError } from '../src/cloud.js';
import { createDeviceKeyPair } from '../src/crypto.js';
import { CredentialsStore } from '../src/store.js';

process.env.CHERRY_MACHINE_ID = '0123456789abcdef0123456789abcdef';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

async function startMockServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      Promise.resolve(handler(req, Buffer.concat(chunks), res)).catch((error) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: String(error) }));
        }
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function json(res, status, payload, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeSession(origin, overrides = {}) {
  return {
    apiOrigin: origin,
    accessToken: 'access-1',
    accessExpiresAt: Date.now() + 3_600_000,
    refreshToken: 'refresh-1',
    sessionId: 'sess-1',
    sessionExpiresAt: Date.now() + 86_400_000,
    deviceId: 'dev-1',
    accountId: 'acct-1',
    displayName: 'Tester',
    ...overrides
  };
}

function makeCloud(origin, session, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-test-'));
  const store = new CredentialsStore(dir);
  const cloud = new CherryCloudClient({ origin, store, dataDir: dir, logger: silentLogger, ...opts });
  cloud.device = createDeviceKeyPair();
  cloud.session = session ? { ...session } : null;
  cloud.persist();
  return { cloud, store, dir };
}

test('authenticatedFetch throws SessionRequiredError instead of returning synthetic Response', async (t) => {
  let hits = 0;
  const mock = await startMockServer(async (req, body, res) => {
    hits += 1;
    json(res, 200, {});
  });
  t.after(mock.close);
  const { cloud } = makeCloud(mock.origin, null);
  await assert.rejects(
    cloud.authenticatedFetch('/v1/chat/completions', { method: 'POST', body: '{}' }),
    (err) => err instanceof SessionRequiredError
  );
  assert.equal(hits, 0);
});

test('401 AUTH_REQUIRED triggers single-flight refresh and retries with same Idempotency-Key', async (t) => {
  let refreshCalls = 0;
  const attempts = [];
  const mock = await startMockServer(async (req, body, res) => {
    if (req.url === '/api/v1/product-sessions/refresh') {
      refreshCalls += 1;
      assert.equal(req.headers.authorization, undefined);
      await sleep(40);
      json(res, 200, {
        token_set: {
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 3600,
          session_id: 'sess-1',
          session_expires_at: new Date(Date.now() + 86_400_000).toISOString()
        }
      });
      return;
    }
    if (req.url === '/v1/chat/completions') {
      attempts.push({ auth: req.headers.authorization, idem: req.headers['idempotency-key'], body: body.toString() });
      if (req.headers.authorization === 'Bearer access-1') {
        json(res, 401, { error: 'auth required' }, { 'cherry-error-code': 'AUTH_REQUIRED' });
      } else {
        json(res, 200, { ok: true, token: req.headers.authorization });
      }
      return;
    }
    json(res, 404, {});
  });
  t.after(mock.close);
  const { cloud } = makeCloud(mock.origin, makeSession(mock.origin));

  const results = await Promise.all([
    cloud.authenticatedFetch('/v1/chat/completions', { method: 'POST', body: '{"a":1}' }, { idempotencyKey: 'idem-fixed-1' }),
    cloud.authenticatedFetch('/v1/chat/completions', { method: 'POST', body: '{"b":2}' }, { idempotencyKey: 'idem-fixed-2' }),
    cloud.authenticatedFetch('/v1/chat/completions', { method: 'POST', body: '{"c":3}' }, { idempotencyKey: 'idem-fixed-3' })
  ]);
  for (const response of results) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, token: 'Bearer access-2' });
  }
  assert.equal(refreshCalls, 1);
  assert.equal(attempts.length, 6);
  for (const idem of ['idem-fixed-1', 'idem-fixed-2', 'idem-fixed-3']) {
    const matching = attempts.filter((a) => a.idem === idem);
    assert.equal(matching.length, 2);
    assert.equal(matching[0].body, matching[1].body);
  }
  assert.equal(cloud.session.refreshToken, 'refresh-2');
});

test('stale refresh failure does not clear a newer session that arrived mid-refresh', async (t) => {
  let releaseRefresh;
  const gate = new Promise((resolve) => { releaseRefresh = resolve; });
  let refreshStarted;
  const started = new Promise((resolve) => { refreshStarted = resolve; });

  const mock = await startMockServer(async (req, body, res) => {
    if (req.url === '/api/v1/product-sessions/refresh') {
      refreshStarted();
      await gate;
      json(res, 401, { error: 'invalid_grant' }, { 'cherry-error-code': 'AUTH_REQUIRED' });
      return;
    }
    json(res, 200, { ok: true });
  });
  t.after(mock.close);

  const { cloud } = makeCloud(mock.origin, makeSession(mock.origin, { accessExpiresAt: Date.now() - 10_000 }));
  const call = cloud.authenticatedFetch('/v1/chat/completions', { method: 'POST', body: '{}' }).catch((err) => err);
  await started;

  cloud.session = { ...makeSession(mock.origin, { accessToken: 'new-access', refreshToken: 'new-refresh', accountId: 'acct-NEW' }) };
  releaseRefresh();

  const result = await call;
  assert.ok(result instanceof RefreshError);
  assert.equal(cloud.session.accountId, 'acct-NEW');
  assert.equal(cloud.session.refreshToken, 'new-refresh');
});

test('non-inference requests enforce controlTimeoutMs and combine caller signal', async (t) => {
  const mock = await startMockServer(async (req, body, res) => {
    await sleep(2000);
    if (!res.writableEnded) json(res, 200, {});
  });
  t.after(mock.close);
  const { cloud } = makeCloud(mock.origin, makeSession(mock.origin), { controlTimeoutMs: 200 });
  const start = Date.now();
  await assert.rejects(cloud.getAccount(), (err) => err?.name === 'TimeoutError' || err?.name === 'AbortError');
  assert.ok(Date.now() - start < 1500, 'control timeout should fire well before server response');

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const start2 = Date.now();
  await assert.rejects(cloud.getAccount(ac.signal), (err) => err?.name === 'AbortError' || err?.name === 'TimeoutError');
  assert.ok(Date.now() - start2 < 1000);
});

test('resolveEntitledModel debounces forced re-sync for unknown model IDs', async (t) => {
  let accountCalls = 0;
  const mock = await startMockServer(async (req, body, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/v1/account') {
      accountCalls += 1;
      json(res, 200, {
        entitlements: [{ status: 'active', model_ids: ['m1'] }],
        quota_pools: []
      });
      return;
    }
    if (url.pathname === '/v1/models') {
      json(res, 200, {
        data: [{ id: 'm1', display_name: 'Model 1', endpoint_type: 'openai-chat-completions', capabilities: [] }]
      });
      return;
    }
    json(res, 404, {});
  });
  t.after(mock.close);
  const { cloud } = makeCloud(mock.origin, makeSession(mock.origin));

  assert.equal(await cloud.resolveEntitledModel('missing'), null);
  assert.equal(await cloud.resolveEntitledModel('missing'), null);
  assert.equal(accountCalls, 1, 'fresh model sync should not force a second immediate sync for unknown model');

  cloud.modelSyncCache.expiresAt = Date.now() - 1;
  cloud.modelSyncCache.syncedAt = Date.now() - 30_000;
  assert.equal(await cloud.resolveEntitledModel('missing'), null);
  assert.equal(await cloud.resolveEntitledModel('missing'), null);
  assert.equal(accountCalls, 2, 'expired cache syncs once, then debounces immediate repeats');

  const found = await cloud.resolveEntitledModel('m1');
  assert.equal(found.id, 'm1');
});

test('external login written to store is picked up without restarting serve', () => {
  const mockOrigin = 'http://127.0.0.1:1';
  const { cloud, dir } = makeCloud(mockOrigin, null, { storeReloadMs: 0 });
  assert.equal(cloud.isSignedIn(), false);

  const externalStore = new CredentialsStore(dir);
  externalStore.save({
    version: 1,
    devicePublicKey: cloud.device.publicKey,
    devicePrivateKey: cloud.device.privateKey,
    session: makeSession(mockOrigin, { accountId: 'ext-acct' })
  });
  const filePath = path.join(dir, 'credentials.json');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(filePath, future, future);

  assert.equal(cloud.isSignedIn(), true);
  assert.equal(cloud.session.accountId, 'ext-acct');

  cloud.clearSession();
  assert.equal(cloud.isSignedIn(), false);
});