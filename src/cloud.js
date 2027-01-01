import {
  clientSignature,
  computeMachineCode,
  createAuthorizationSecrets,
  createDeviceKeyPair,
  createDeviceSignature,
  createIdempotencyKey
} from './crypto.js';
import { resolveMachineId } from './machineId.js';

const ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000;
const CONTROL_TIMEOUT_MS = 30_000;
const MODEL_CATALOG_PATH = '/v1/models?limit=1000&catalog=full';
const MODEL_SYNC_CACHE_TTL_MS = 60_000;
const INFERENCE_PATHS = new Set(['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens']);
const MIN_MODEL_RESYNC_INTERVAL_MS = 5_000;
const SYNC_INVALIDATING_FORBIDDEN_CODES = new Set(['ENTITLEMENT_INACTIVE', 'AMD_ACTIVATION_REQUIRED', 'AMD_CREDENTIAL_INVALID']);

export class CherryCloudError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'CherryCloudError';
    this.status = status;
    this.code = code;
  }
}

export class SessionRequiredError extends CherryCloudError {
  constructor() {
    super('Cherry Cloud account is not signed in');
    this.name = 'SessionRequiredError';
  }
}

export class RefreshError extends CherryCloudError {
  constructor(status, code, detail = '') {
    const suffix = detail ? `: ${String(detail).slice(0, 200)}` : '';
    super(`Cherry Cloud session refresh failed (${status})${suffix}`, { status, code });
    this.name = 'RefreshError';
  }
}
function isAmdModel(model) {
  return model.provider === 'amd';
}

function platformName() {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'win32') return 'windows';
  throw new Error(`Cherry Cloud login is not supported on ${process.platform}`);
}

function cherryErrorCode(response) {
  return response.headers.get('cherry-error-code');
}

function requiresLogin(response) {
  const code = cherryErrorCode(response);
  return response.status === 401 && (code === 'SESSION_EXPIRED' || code === 'REAUTH_REQUIRED');
}

function isAccountDisabled(response) {
  return cherryErrorCode(response) === 'ACCOUNT_DISABLED';
}

function isQuotaRefusal(response) {
  return response.status === 429 && cherryErrorCode(response) === 'QUOTA_EXHAUSTED';
}

export class CherryCloudClient {
  constructor({
    origin,
    store,
    dataDir,
    logger,
    clientVersion = '2.2.9',
    controlTimeoutMs = CONTROL_TIMEOUT_MS,
    modelCacheTtlMs = MODEL_SYNC_CACHE_TTL_MS,
    storeReloadMs = 5000
  }) {
    this.origin = origin.replace(/\/+$/, '');
    this.store = store ?? null;
    this.dataDir = dataDir;
    this.logger = logger ?? console;
    this.clientVersion = clientVersion;
    this.controlTimeoutMs = controlTimeoutMs;
    this.modelCacheTtlMs = modelCacheTtlMs;
    this.storeReloadMs = storeReloadMs;
    this.lastStoreCheckAt = 0;
    this.lastStoreMtime = null;
    this.device = null;
    this.machineCode = null;
    this.session = null;
    this.refreshPromise = null;
    this.modelSyncCache = null;
    this.modelSyncPromise = null;
  }
  init() {
    const stored = this.store?.load() ?? null;
    this.lastStoreMtime = this.store?.modifiedAt?.() ?? null;
    this.lastStoreCheckAt = Date.now();
    if (stored) {
      this.device = { publicKey: stored.devicePublicKey, privateKey: stored.devicePrivateKey };
      if (stored.session) {
        this.session = { ...stored.session, apiOrigin: stored.session.apiOrigin || this.origin };
      }
    }
  }

  reloadStoreIfNeeded() {
    if (!this.store || this.session) return;
    const now = Date.now();
    if (now - this.lastStoreCheckAt < this.storeReloadMs) return;
    this.lastStoreCheckAt = now;
    const mtime = this.store.modifiedAt?.() ?? null;
    if (!mtime || mtime === this.lastStoreMtime) return;
    const stored = this.store.load();
    this.lastStoreMtime = mtime;
    if (!stored?.session?.refreshToken) return;
    if (Number(stored.session.sessionExpiresAt) <= now) return;
    this.device = { publicKey: stored.devicePublicKey, privateKey: stored.devicePrivateKey };
    this.session = { ...stored.session, apiOrigin: stored.session.apiOrigin || this.origin };
    this.modelSyncCache = null;
    this.logger.info?.('Reloaded Cherry Cloud session written by an external login');
  }

  isSignedIn() {
    this.reloadStoreIfNeeded();
    return Boolean(this.session && this.session.refreshToken);
  }
  getMachineCode() {
    if (this.machineCode) return this.machineCode;
    const machineId = resolveMachineId(this.dataDir);
    this.machineCode = computeMachineCode(process.platform, machineId);
    return this.machineCode;
  }

  ensureDevice() {
    if (this.device) return this.device;
    const device = createDeviceKeyPair();
    this.device = device;
    this.persist();
    return device;
  }

  persist() {
    if (!this.store || !this.device) return;
    this.store.save({
      version: 1,
      devicePublicKey: this.device.publicKey,
      devicePrivateKey: this.device.privateKey,
      session: this.session
        ? {
            apiOrigin: this.session.apiOrigin,
            accessToken: this.session.accessToken,
            accessExpiresAt: this.session.accessExpiresAt,
            refreshToken: this.session.refreshToken,
            sessionId: this.session.sessionId,
            sessionExpiresAt: this.session.sessionExpiresAt,
            deviceId: this.session.deviceId,
            accountId: this.session.accountId,
            displayName: this.session.displayName ?? null
          }
        : null
    });
    this.lastStoreMtime = this.store.modifiedAt?.() ?? null;
    this.lastStoreCheckAt = Date.now();
  }

  clearSession() {
    this.session = null;
    this.modelSyncCache = null;
    this.persist();
  }
  async postJson(path, body, signal) {
    const bodyString = JSON.stringify(body);
    const signature = clientSignature({ method: 'POST', path, body: bodyString });
    const timeout = AbortSignal.timeout(this.controlTimeoutMs);
    const response = await fetch(`${this.origin}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...signature },
      body: bodyString,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (response.status === 426) throw new CherryCloudError('Cherry Cloud rejected this client version (426). Set CHERRY_CLIENT_VERSION to match a newer Cherry Studio release.', { status: 426, code: 'CLIENT_VERSION_UNSUPPORTED' });
    if (isAccountDisabled(response)) throw new CherryCloudError('Cherry Cloud account is disabled', { status: response.status, code: 'ACCOUNT_DISABLED' });
    if (response.status === 400 && cherryErrorCode(response) === 'AUTHORIZATION_INVALID') {
      throw new CherryCloudError('Cherry Cloud rejected the desktop authorization', { status: 400, code: 'AUTHORIZATION_INVALID' });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new CherryCloudError(`Cherry Cloud login request failed (${response.status})${text ? `: ${text.slice(0, 300)}` : ''}`, {
        status: response.status,
        code: cherryErrorCode(response) ?? undefined
      });
    }
    return response.json();
  }

  async createAuthorization(callbackPort) {
    const device = this.ensureDevice();
    const machineCode = this.getMachineCode();
    const secrets = createAuthorizationSecrets();
    const created = await this.postJson('/api/v1/desktop/authorizations', {
      state: secrets.state,
      code_challenge: secrets.codeChallenge,
      code_challenge_method: 'S256',
      device_public_key: device.publicKey,
      machine_code: machineCode,
      platform: platformName(),
      client_version: this.clientVersion,
      ...(callbackPort ? { callback_port: callbackPort } : {})
    });
    return {
      authorizationId: created.authorization_id,
      authorizationUrl: created.authorization_url,
      expiresAt: created.expires_at,
      ...secrets
    };
  }

  async exchangeAuthorization(pending, handoffCode) {
    const exchanged = await this.postJson(`/api/v1/desktop/authorizations/${encodeURIComponent(pending.authorizationId)}/exchange`, {
      state: pending.state,
      handoff_code: handoffCode,
      code_verifier: pending.codeVerifier
    });
    const tokenSet = exchanged.token_set;
    this.session = {
      apiOrigin: this.origin,
      accessToken: tokenSet.access_token,
      accessExpiresAt: Date.now() + tokenSet.expires_in * 1000,
      refreshToken: tokenSet.refresh_token,
      sessionId: tokenSet.session_id,
      sessionExpiresAt: Date.parse(tokenSet.session_expires_at),
      deviceId: exchanged.account.device.id,
      accountId: exchanged.account.account.id,
      displayName: exchanged.account.account.display_name ?? null
    };
    this.persist();
    this.modelSyncCache = null;
    return exchanged;
  }

  async refreshSession() {
    if (!this.session) throw new SessionRequiredError();
    const session = this.session;
    const body = JSON.stringify({ session_id: session.sessionId, refresh_token: session.refreshToken });
    const url = new URL('/api/v1/product-sessions/refresh', session.apiOrigin);
    const response = await this.signedFetch(
      url,
      { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(this.controlTimeoutMs) },
      session,
      { bearer: false }
    );
    if (!response.ok) {
      const code = cherryErrorCode(response) ?? undefined;
      const detail = await response.text().catch(() => '');
      if (this.session === session && (isAccountDisabled(response) || requiresLogin(response) || (response.status === 401 && code === 'AUTH_REQUIRED'))) {
        this.clearSession();
      }
      throw new RefreshError(response.status, code, detail);
    }    const payload = await response.json();
    const refreshed = payload?.token_set;
    if (!refreshed || !refreshed.access_token) {
      throw new CherryCloudError('Cherry Cloud session refresh returned an invalid response');
    }
    if (this.session !== session) throw new CherryCloudError('Cherry Cloud session changed while refresh was in progress');
    this.session = {
      ...session,
      accessToken: refreshed.access_token,
      accessExpiresAt: Date.now() + refreshed.expires_in * 1000,
      refreshToken: refreshed.refresh_token,
      sessionId: refreshed.session_id,
      sessionExpiresAt: Date.parse(refreshed.session_expires_at)
    };
    this.persist();
    return this.session;
  }

  async activeSession(forceRefresh = false) {
    if (!this.session) throw new SessionRequiredError();
    if (this.session.sessionExpiresAt <= Date.now()) {
      this.clearSession();
      throw new SessionRequiredError();
    }
    if (!forceRefresh && this.session.accessToken && this.session.accessExpiresAt - ACCESS_TOKEN_REFRESH_SKEW_MS > Date.now()) {
      return this.session;
    }
    if (this.refreshPromise) return this.refreshPromise;
    const promise = this.refreshSession().finally(() => {
      if (this.refreshPromise === promise) this.refreshPromise = null;
    });
    this.refreshPromise = promise;
    return promise;
  }

  async signedFetch(url, init, session, options = {}) {
    const device = this.device;
    if (!device) throw new CherryCloudError('Cherry Cloud device credentials are unavailable');
    const machineCode = this.getMachineCode();
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body === undefined || init?.body === null ? Buffer.alloc(0) : Buffer.from(typeof init.body === 'string' ? init.body : JSON.stringify(init.body), 'utf8');
    const headers = new Headers(init?.headers);
    for (const name of [
      'Cherry-Device-ID',
      'Cherry-Machine-Code',
      'Cherry-Request-ID',
      'Cherry-Timestamp',
      'Cherry-Body-SHA256',
      'Cherry-Signature-Version',
      'Cherry-Signature'
    ]) {
      headers.delete(name);
    }
    headers.delete('Content-Encoding');
    headers.set('Cherry-Device-ID', session.deviceId);
    if (options.bearer) headers.set('Authorization', `Bearer ${session.accessToken}`);
    else headers.delete('Authorization');
    if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey);
    const requestTarget = `${url.pathname}${url.search}`;
    const signature = createDeviceSignature({
      privateKey: device.privateKey,
      machineCode,
      method,
      requestTarget,
      body,
      idempotencyKey: options.idempotencyKey
    });
    for (const [name, value] of Object.entries(signature)) headers.set(name, value);
    return fetch(url.toString(), {
      method,
      headers,
      body: body.byteLength > 0 ? body : undefined,
      redirect: 'error',
      signal: init?.signal
    });
  }

  async authenticatedFetch(path, init = {}, options = {}) {
    let session = await this.activeSession(Boolean(options.forceRefresh));

    const url = new URL(path, `${session.apiOrigin}/`);
    const method = (init.method ?? 'GET').toUpperCase();
    const isInference = options.inference ?? INFERENCE_PATHS.has(url.pathname);
    let idempotencyKey = options.idempotencyKey ?? null;
    if (isInference && !idempotencyKey) idempotencyKey = new Headers(init.headers).get('idempotency-key');
    if (isInference && !idempotencyKey) idempotencyKey = createIdempotencyKey();

    const signals = [];
    if (init.signal) signals.push(init.signal);
    if (!isInference) signals.push(AbortSignal.timeout(this.controlTimeoutMs));
    if (options.timeoutMs > 0) signals.push(AbortSignal.timeout(options.timeoutMs));
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const requestInit = signal ? { ...init, method, signal } : { ...init, method };

    const canReplayBody = init.body == null || typeof init.body === 'string' || Buffer.isBuffer(init.body);
    let response = await this.signedFetch(url, requestInit, session, { bearer: true, idempotencyKey });
    if (isAccountDisabled(response) || requiresLogin(response)) {
      if (this.session === session) this.clearSession();
      return response;
    }
    const code = cherryErrorCode(response);
    if ((response.status === 403 && code && SYNC_INVALIDATING_FORBIDDEN_CODES.has(code)) || isQuotaRefusal(response)) {
      this.modelSyncCache = null;
    }
    if (isInference && isQuotaRefusal(response)) return response;

    const refreshRequired = response.status === 401 && code === 'AUTH_REQUIRED';
    const replayed = response.status === 409 && code === 'REQUEST_REPLAYED';
    if ((!refreshRequired && !replayed) || !canReplayBody) return response;

    await response.body?.cancel?.().catch(() => {});
    session = await this.activeSession(true);
    response = await this.signedFetch(url, requestInit, session, { bearer: true, idempotencyKey });
    if ((isAccountDisabled(response) || requiresLogin(response)) && this.session === session) this.clearSession();
    if (isInference && isQuotaRefusal(response)) this.modelSyncCache = null;
    return response;
  }
  async guestFetch(path, init = {}) {
    const url = new URL(path, `${this.origin}/`);
    const headers = new Headers(init.headers);
    headers.delete('Authorization');
    for (const name of [...headers.keys()]) {
      if (name.toLowerCase().startsWith('cherry-')) headers.delete(name);
    }
    const signature = clientSignature({
      method: init.method ?? 'GET',
      path: url.pathname,
      query: url.search.slice(1),
      body: init.body ?? ''
    });
    for (const [name, value] of Object.entries(signature)) headers.set(name, value);
    const timeout = AbortSignal.timeout(this.controlTimeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetch(url.toString(), { ...init, headers, redirect: 'error', signal });
  }
  async getAccount(signal) {
    const response = await this.authenticatedFetch('/api/v1/account', { method: 'GET', signal });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new CherryCloudError(`Cherry Cloud account request failed (${response.status})${text ? `: ${text.slice(0, 200)}` : ''}`, { status: response.status });
    }
    return response.json();
  }

  async getCatalog(signal) {
    const init = { method: 'GET', headers: { 'anthropic-version': '2023-06-01' }, signal };
    const response = this.isSignedIn()
      ? await this.authenticatedFetch(MODEL_CATALOG_PATH, init)
      : await this.guestFetch(MODEL_CATALOG_PATH, init);
    if (!response.ok) {
      throw new CherryCloudError(`Cherry Cloud model catalog request failed (${response.status})`, { status: response.status });
    }
    return response.json();
  }

  /**
   * Resolve the models this account may call, mirroring Cherry Studio's projection:
   * active entitlements + standalone models + AMD models that need no activation.
   */
  async getEntitledModels({ force = false } = {}) {
    if (!this.isSignedIn()) return [];
    if (!force && this.modelSyncCache && this.modelSyncCache.expiresAt > Date.now()) {
      return this.modelSyncCache.models;
    }
    if (this.modelSyncPromise) return this.modelSyncPromise;
    const promise = (async () => {
      const [account, catalog] = await Promise.all([this.getAccount(), this.getCatalog()]);
      const activeEntitlements = (account.entitlements || []).filter((entitlement) => entitlement.status === 'active');
      const entitledModelIds = new Set(activeEntitlements.flatMap((entitlement) => entitlement.model_ids || []));
      const signedIn = true;
      const usable = (model) => {
        if (isAmdModel(model)) return model.activation_required !== true;
        if (model.standalone === true) return signedIn || model.requires_login === false;
        return entitledModelIds.has(model.id);
      };
      const quotaAvailableByModelId = new Map();
      for (const pool of account.quota_pools || []) {
        const poolAvailable = (pool.windows || []).every((window) => window.used_units < window.limit_units);
        for (const modelId of pool.model_ids || []) {
          quotaAvailableByModelId.set(modelId, (quotaAvailableByModelId.get(modelId) ?? false) || poolAvailable);
        }
      }
      const models = (catalog.data || []).filter(usable).map((model) => ({
        id: model.id,
        display_name: model.display_name,
        endpoint_type: model.endpoint_type,
        context_window: model.context_window,
        max_output_tokens: model.max_output_tokens,
        capabilities: model.capabilities || [],
        available_features: model.available_features || [],
        provider: model.provider ?? null,
        quota_exhausted: quotaAvailableByModelId.get(model.id) === false
      }));
      const now = Date.now();
      this.modelSyncCache = { models, expiresAt: now + this.modelCacheTtlMs, syncedAt: now };
      return models;
    })().finally(() => {
      if (this.modelSyncPromise === promise) this.modelSyncPromise = null;
    });
    this.modelSyncPromise = promise;
    return promise;
  }

  async resolveEntitledModel(apiModelId) {
    let models = await this.getEntitledModels();
    let match = models.find((model) => model.id === apiModelId);
    if (!match && (!this.modelSyncCache || Date.now() - this.modelSyncCache.syncedAt > MIN_MODEL_RESYNC_INTERVAL_MS)) {
      models = await this.getEntitledModels({ force: true });
      match = models.find((model) => model.id === apiModelId);
    }
    return match ?? null;
  }
}