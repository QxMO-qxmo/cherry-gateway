import test from 'node:test';
import assert from 'node:assert/strict';
import { CherryCloudError } from '../src/cloud.js';
import { extractHandoffCode, LoginCoordinator, parseCallbackInput } from '../src/loginFlow.js';

const pending = {
  authorizationId: 'auth-123',
  state: 'state-xyz',
  expiresAt: new Date(Date.now() + 60_000).toISOString()
};
const code = 'AbCdEfGhIjKlMnOpQrStUvWx123456';

test('parseCallbackInput parses full URLs, query strings, paths, and bare codes', () => {
  const fullUrl = `http://127.0.0.1:23333/cloud-auth/callback?authorization_id=auth-123&state=state-xyz&handoff_code=${code}`;
  assert.deepEqual(parseCallbackInput(fullUrl, pending), { handoffCode: code });
  assert.deepEqual(parseCallbackInput(`authorization_id=auth-123&state=state-xyz&handoff_code=${code}`, pending), { handoffCode: code });
  assert.deepEqual(parseCallbackInput(`/cloud-auth/callback?authorization_id=auth-123&state=state-xyz&handoff_code=${code}`, pending), { handoffCode: code });
  assert.deepEqual(parseCallbackInput(`"${code}"`, pending), { handoffCode: code });
  assert.equal(parseCallbackInput('too-short', pending), null);
  assert.equal(parseCallbackInput('', pending), null);
  assert.equal(parseCallbackInput(null, pending), null);
});

test('parseCallbackInput rejects mismatched state, authorization_id, error param, and missing code', () => {
  const wrongState = `http://127.0.0.1/cb?authorization_id=auth-123&state=wrong&handoff_code=${code}`;
  assert.throws(() => parseCallbackInput(wrongState, pending), (err) => err instanceof CherryCloudError && err.status === 400);
  const wrongAuth = `http://127.0.0.1/cb?authorization_id=other&state=state-xyz&handoff_code=${code}`;
  assert.throws(() => parseCallbackInput(wrongAuth, pending), /authorization_id does not match/);
  const denied = 'http://127.0.0.1/cb?error=access_denied';
  assert.throws(() => parseCallbackInput(denied, pending), /access_denied/);
  const noCode = 'http://127.0.0.1/cb?authorization_id=auth-123&state=state-xyz';
  assert.throws(() => parseCallbackInput(noCode, pending), /missing handoff_code/);
  assert.throws(() => parseCallbackInput('http://[invalid', pending), (err) => err instanceof CherryCloudError && err.status === 400);
});

test('extractHandoffCode accepts url or handoff_code fields and validates pending state', () => {
  assert.equal(extractHandoffCode({ handoff_code: code }, pending), code);
  assert.equal(extractHandoffCode({ url: `http://127.0.0.1/cb?handoff_code=${code}` }, pending), code);
  assert.throws(() => extractHandoffCode({ url: 'http://127.0.0.1/cb?state=nope&handoff_code=' + code }, pending), /state does not match/);
  assert.equal(extractHandoffCode({ url: 'garbage input' }, pending), null);
});

test('LoginCoordinator joins same-code concurrent exchanges and rejects conflicting codes with 409', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cloud = {
    async createAuthorization() { return pending; },
    async exchangeAuthorization(p, handoffCode) {
      calls += 1;
      assert.equal(p, pending);
      assert.equal(handoffCode, code);
      await gate;
      return { ok: true };
    }
  };
  const coordinator = new LoginCoordinator(cloud);
  await coordinator.start({ callbackPort: 1234 });
  const first = coordinator.complete(code);
  const second = coordinator.complete(code);
  assert.equal(first, second);
  await assert.rejects(coordinator.complete('AnotherDifferentCode1234567890'), (err) => err.status === 409 && err.code === 'LOGIN_EXCHANGE_IN_PROGRESS');
  release();
  assert.deepEqual(await first, { ok: true });
  assert.equal(calls, 1);
  assert.equal(coordinator.status.login_pending, false);
});

test('LoginCoordinator does not let a stale exchange clear a newer pending login', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let call = 0;
  const nextPending = { ...pending, authorizationId: 'auth-new', state: 'state-new' };
  const cloud = {
    async createAuthorization() {
      call += 1;
      return call === 1 ? pending : nextPending;
    },
    async exchangeAuthorization() {
      await gate;
      return { session: 'ok' };
    }
  };
  const coordinator = new LoginCoordinator(cloud);
  await coordinator.start({ callbackPort: 1234 });
  const oldExchange = coordinator.complete(code);
  await coordinator.start({ callbackPort: 1234 });
  release();
  await assert.rejects(oldExchange, (err) => err.status === 409 && err.code === 'LOGIN_SUPERSEDED');
  assert.equal(coordinator.pending.authorizationId, 'auth-new');
  assert.equal(coordinator.status.login_pending, true);
});

test('LoginCoordinator cancel/logout prevents an in-flight exchange from resurrecting the session', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let cleared = 0;
  let signedIn = false;
  const cloud = {
    async createAuthorization() { return pending; },
    async exchangeAuthorization() {
      await gate;
      signedIn = true;
      return { session: 'ok' };
    },
    clearSession() {
      cleared += 1;
      signedIn = false;
    }
  };
  const coordinator = new LoginCoordinator(cloud);
  await coordinator.start({ callbackPort: 1234 });
  const exchange = coordinator.complete(code);
  coordinator.cancel();
  cloud.clearSession();
  release();
  await assert.rejects(exchange, (err) => err.status === 409 && err.code === 'LOGIN_SUPERSEDED');
  assert.equal(signedIn, false);
  assert.equal(cleared, 2);
  assert.equal(coordinator.status.login_pending, false);
});

test('LoginCoordinator rejects expired or missing pending authorizations', async () => {
  const coordinator = new LoginCoordinator({});
  await assert.rejects(coordinator.complete(code), (err) => err.status === 400 && /No pending login/.test(err.message));
  coordinator.pending = { ...pending, expiresAt: new Date(Date.now() - 1000).toISOString() };
  await assert.rejects(coordinator.complete(code), /expired/);
  assert.equal(coordinator.status.login_pending, false);
});