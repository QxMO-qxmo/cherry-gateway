import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createGatewayServer } from '../src/gateway.js';
import { RefreshError, SessionRequiredError } from '../src/cloud.js';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
const API_KEY = 'cs-sk-test-key-1234567890';
const CODE = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6';

const MODELS = [
  {
    id: 'm-openai',
    display_name: 'OpenAI Model',
    endpoint_type: 'openai-chat-completions',
    context_window: 128000,
    capabilities: [],
    quota_exhausted: false
  },
  {
    id: 'm-anthropic',
    display_name: 'Anthropic Model',
    endpoint_type: 'anthropic-messages',
    context_window: 200000,
    capabilities: [],
    quota_exhausted: false
  }
];

function makeCloud(overrides = {}) {
  const state = { signedIn: true };
  return {
    state,
    session: { displayName: 'Tester', accountId: 'acc-1', sessionExpiresAt: Date.now() + 3600_000 },
    isSignedIn() { return state.signedIn; },
    async getEntitledModels() { return MODELS; },
    async resolveEntitledModel(id) { return MODELS.find((m) => m.id === id) ?? null; },
    clearSession() { state.signedIn = false; },
    async createAuthorization(callbackPort) {
      return {
        authorizationId: 'auth-1',
        authorizationUrl: `https://auth.example.test/authorize?state=st-1&cb=${callbackPort}`,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        state: 'st-1',
        codeVerifier: 'verifier'
      };
    },
    async exchangeAuthorization(pending, handoffCode) {
      state.signedIn = true;
      return { accountId: 'acc-1' };
    },
    async authenticatedFetch() {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
    ...overrides
  };
}

async function startGateway(t, { cloud = makeCloud(), config = {} } = {}) {
  const server = createGatewayServer({
    cloud,
    apiKey: API_KEY,
    logger: silentLogger,
    config: { modelPrefix: 'cherryai-subscription:', maxBodyBytes: 64 * 1024 * 1024, ...config }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function authHeaders(extra = {}) {
  return { authorization: `Bearer ${API_KEY}`, ...extra };
}

async function postJson(base, path, payload, headers = {}) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json', ...headers }),
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, headers: res.headers, body: parsed };
}

test('healthz is local-only; /admin page public static with CSP; admin API and callback protected', async (t) => {
  let modelListCalls = 0;
  const cloud = makeCloud({
    async getEntitledModels() {
      modelListCalls += 1;
      throw new Error('upstream unavailable');
    }
  });
  const base = await startGateway(t, { cloud });

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.signed_in, true);
  assert.equal(modelListCalls, 0, 'healthz must not call upstream model list');

  const page = await fetch(`${base}/admin`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.ok(page.headers.get('content-security-policy'));
  const html = await page.text();
  assert.ok(html.includes('cherry-gateway'));
  assert.ok(!html.includes(API_KEY));

  const unauthStatus = await fetch(`${base}/admin/status`);
  assert.equal(unauthStatus.status, 401);

  const authStatus = await fetch(`${base}/admin/status`, { headers: authHeaders() });
  assert.equal(authStatus.status, 200);
  assert.equal((await authStatus.json()).signed_in, true);

  const cb = await fetch(`${base}/cloud-auth/callback?authorization_id=auth-1&state=st-1&handoff_code=${CODE}`);
  assert.equal(cb.status, 404, 'public loopback callback disabled by default');
});

test('route table validates endpoint_type and formats 404/400 errors per protocol', async (t) => {
  const base = await startGateway(t);

  const openAiWrongEp = await postJson(base, '/v1/chat/completions', { model: 'cherryai-subscription:m-anthropic', messages: [] });
  assert.equal(openAiWrongEp.status, 400);
  assert.ok(openAiWrongEp.body.error && !openAiWrongEp.body.type);
  assert.equal(openAiWrongEp.body.error.code, 'model_endpoint_mismatch');

  const anthWrongEp = await postJson(base, '/v1/messages', { model: 'm-openai', max_tokens: 10, messages: [] });
  assert.equal(anthWrongEp.status, 400);
  assert.equal(anthWrongEp.body.type, 'error');
  assert.equal(anthWrongEp.body.error.type, 'invalid_request_error');

  const openAiMissing = await postJson(base, '/v1/chat/completions', { model: 'nope', messages: [] });
  assert.equal(openAiMissing.status, 404);
  assert.equal(openAiMissing.body.error.code, 'model_not_found');

  const anthMissing = await postJson(base, '/v1/messages', { model: 'nope', max_tokens: 10, messages: [] });
  assert.equal(anthMissing.status, 404);
  assert.equal(anthMissing.body.type, 'error');
  assert.equal(anthMissing.body.error.type, 'not_found_error');
});

test('inference forwarding strips prefix and client auth, passes anthropic headers', async (t) => {
  const calls = [];
  const cloud = makeCloud({
    async authenticatedFetch(path, init, options) {
      calls.push({ path, init, options });
      return new Response('data: chunk\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  const base = await startGateway(t, { cloud });

  const chat = await postJson(base, '/v1/chat/completions', { model: 'cherryai-subscription:m-openai', stream: true });
  assert.equal(chat.status, 200);
  assert.equal(chat.body, 'data: chunk\n\n');

  assert.equal(calls[0].path, '/v1/chat/completions');
  assert.equal(JSON.parse(calls[0].init.body).model, 'm-openai');
  assert.equal(calls[0].init.headers.get('authorization'), null);
  assert.ok(calls[0].options.idempotencyKey);

  const msgRes = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-2024' }),
    body: JSON.stringify({ model: 'cherryai-subscription:m-anthropic', max_tokens: 64, messages: [] })
  });
  assert.equal(msgRes.status, 200);
  assert.equal(calls[1].path, '/v1/messages');
  assert.equal(calls[1].init.headers.get('anthropic-version'), '2023-06-01');
  assert.equal(calls[1].init.headers.get('anthropic-beta'), 'tools-2024');

  await postJson(base, '/v1/messages/count_tokens', { model: 'm-anthropic', messages: [] });
  assert.equal(calls[2].path, '/v1/messages/count_tokens');
});

test('session and upstream errors are formatted for OpenAI vs Anthropic clients', async (t) => {
  let mode = 'session';
  const cloud = makeCloud({
    async authenticatedFetch() {
      if (mode === 'session') throw new SessionRequiredError();
      if (mode === 'refresh5xx') throw new RefreshError(500, 'INTERNAL');
      if (mode === 'quota') {
        return new Response(JSON.stringify({ message: 'quota exceeded' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'cherry-error-code': 'QUOTA_EXHAUSTED', 'retry-after': '30' }
        });
      }
    }
  });
  const base = await startGateway(t, { cloud });

  const openAiErr = await postJson(base, '/v1/chat/completions', { model: 'm-openai', messages: [] });
  assert.equal(openAiErr.status, 401);
  assert.equal(openAiErr.body.error.code, 'session_required');
  assert.equal(openAiErr.body.type, undefined);

  const anthErr = await postJson(base, '/v1/messages', { model: 'm-anthropic', max_tokens: 10, messages: [] });
  assert.equal(anthErr.status, 401);
  assert.equal(anthErr.body.type, 'error');
  assert.equal(anthErr.body.error.type, 'authentication_error');

  mode = 'refresh5xx';
  const refreshErr = await postJson(base, '/v1/chat/completions', { model: 'm-openai', messages: [] });
  assert.equal(refreshErr.status, 502);
  assert.equal(refreshErr.body.error.code, 'refresh_failed');

  mode = 'quota';
  const quotaAnth = await postJson(base, '/v1/messages', { model: 'm-anthropic', max_tokens: 10, messages: [] });
  assert.equal(quotaAnth.status, 429);
  assert.equal(quotaAnth.body.type, 'error');
  assert.equal(quotaAnth.body.error.type, 'rate_limit_error');
  assert.equal(quotaAnth.body.error.message, 'quota exceeded');
  assert.equal(quotaAnth.headers.get('cherry-error-code'), 'QUOTA_EXHAUSTED');
  assert.equal(quotaAnth.headers.get('retry-after'), '30');

  const quotaOpen = await postJson(base, '/v1/chat/completions', { model: 'm-openai', messages: [] });
  assert.equal(quotaOpen.status, 429);
  assert.equal(quotaOpen.body.error.message, 'quota exceeded');
  assert.equal(quotaOpen.body.error.code, 'QUOTA_EXHAUSTED');
});

test('client disconnect aborts upstream signal while normal completion does not', async (t) => {
  const signals = [];
  const cloud = makeCloud({
    async authenticatedFetch(path, init) {
      signals.push(init.signal);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: first\n\n'));
          init.signal.addEventListener('abort', () => {
            try { controller.error(new Error('aborted')); } catch {}
          });
        }
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
  });
  const base = await startGateway(t, { cloud });

  await new Promise((resolve, reject) => {
    const req = http.request(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json' }
    }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', () => {});
    req.end(JSON.stringify({ model: 'm-openai', messages: [] }));
  });

  const deadline = Date.now() + 2000;
  while (!signals[0]?.aborted && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(signals[0]?.aborted, true, 'upstream signal should abort when client disconnects mid-stream');

  const normalCloud = makeCloud({
    async authenticatedFetch(path, init) {
      signals.push(init.signal);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const base2 = await startGateway(t, { cloud: normalCloud });
  const res = await fetch(`${base2}/v1/chat/completions`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ model: 'm-openai', messages: [] })
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  await new Promise((r) => setTimeout(r, 80));
  const normalSignal = signals[1];
  assert.equal(normalSignal.aborted, false, 'completed request must not abort upstream after success');
});

test('inference first-byte timeout returns 504 in client protocol format', async (t) => {
  const cloud = makeCloud({
    async authenticatedFetch(path, init) {
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      });
    }
  });
  const base = await startGateway(t, { cloud, config: { inferenceFirstByteTimeoutMs: 100 } });
  const res = await postJson(base, '/v1/chat/completions', { model: 'm-openai', messages: [] });
  assert.equal(res.status, 504);
  assert.equal(res.body.error.code, 'upstream_timeout');
});

test('oversized request body returns clean 413 JSON response', async (t) => {
  const base = await startGateway(t, { config: { maxBodyBytes: 1024 } });
  const big = { model: 'm-openai', pad: 'x'.repeat(64 * 1024) };
  const res = await postJson(base, '/v1/chat/completions', big);
  assert.equal(res.status, 413);
  assert.equal(res.body.error.code, 'payload_too_large');
});

test('admin login start, complete with URL validation, and logout lifecycle', async (t) => {
  const cloud = makeCloud();
  cloud.state.signedIn = false;
  let exchangedWith = null;
  cloud.exchangeAuthorization = async (pending, handoffCode) => {
    exchangedWith = { pending, handoffCode };
    cloud.state.signedIn = true;
    cloud.session = { displayName: 'NewUser', accountId: 'acc-new', sessionExpiresAt: Date.now() + 3600_000 };
    return { ok: true };
  };
  const base = await startGateway(t, { cloud });

  const start = await postJson(base, '/admin/login/start', {});
  assert.equal(start.status, 200);
  assert.equal(start.body.authorization_url, 'https://auth.example.test/authorize?state=st-1&cb=' + start.body.callback_port);

  const wrongState = await postJson(base, '/admin/login/complete', {
    url: `http://127.0.0.1/cb?authorization_id=auth-1&state=WRONG&handoff_code=${CODE}`
  });
  assert.equal(wrongState.status, 400);
  assert.match(wrongState.body.error.message, /state does not match/);

  const done = await postJson(base, '/admin/login/complete', {
    url: `http://127.0.0.1:12345/cloud-auth/callback?authorization_id=auth-1&state=st-1&handoff_code=${CODE}`
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.ok, true);
  assert.equal(done.body.signed_in, true);
  assert.equal(exchangedWith.handoffCode, CODE);

  const logout = await postJson(base, '/admin/logout', {});
  assert.equal(logout.status, 200);
  assert.equal(logout.body.signed_in, false);
});