import { CherryCloudError } from './cloud.js';

const HANDOFF_CODE_PATTERN = /^[A-Za-z0-9_-]{20,}$/;

function buildCallbackUrl(text) {
  if (/^https?:\/\//i.test(text)) {
    try {
      return new URL(text);
    } catch {
      throw new CherryCloudError('Callback URL is not a valid URL', { status: 400 });
    }
  }
  if (text.includes('handoff_code=')) {
    const queryStart = text.indexOf('?');
    const query = queryStart >= 0 ? text.slice(queryStart + 1) : text;
    try {
      return new URL(`http://127.0.0.1/cloud-auth/callback?${query}`);
    } catch {
      throw new CherryCloudError('Callback query string is invalid', { status: 400 });
    }
  }
  return null;
}

export function parseCallbackInput(input, pending) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/^["']+|["']+$/g, '').trim();
  if (!trimmed) return null;

  const callbackUrl = buildCallbackUrl(trimmed);
  if (callbackUrl) {
    if (callbackUrl.searchParams.has('error')) {
      throw new CherryCloudError(
        `Cherry Cloud authorization failed: ${callbackUrl.searchParams.get('error')}`,
        { status: 400, code: 'AUTHORIZATION_DENIED' }
      );
    }
    const authorizationId = callbackUrl.searchParams.get('authorization_id');
    const state = callbackUrl.searchParams.get('state');
    const handoffCode = callbackUrl.searchParams.get('handoff_code');
    if (pending?.authorizationId && authorizationId && authorizationId !== pending.authorizationId) {
      throw new CherryCloudError('Callback authorization_id does not match the pending authorization', { status: 400 });
    }
    if (pending?.state && state && state !== pending.state) {
      throw new CherryCloudError('Callback state does not match the pending authorization', { status: 400 });
    }
    if (!handoffCode) {
      throw new CherryCloudError('Callback URL is missing handoff_code', { status: 400 });
    }
    return { handoffCode };
  }

  if (HANDOFF_CODE_PATTERN.test(trimmed)) return { handoffCode: trimmed };
  return null;
}

export function extractHandoffCode(body, pending = null) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.handoff_code === 'string' && body.handoff_code.trim()) {
    const trimmed = body.handoff_code.trim();
    const parsed = parseCallbackInput(trimmed, pending);
    return parsed?.handoffCode ?? trimmed;
  }
  const text = typeof body.url === 'string' ? body.url : typeof body.input === 'string' ? body.input : '';
  const parsed = parseCallbackInput(text, pending);
  return parsed?.handoffCode ?? null;
}

export class LoginCoordinator {
  constructor(cloud) {
    this.cloud = cloud;
    this.pending = null;
    this.exchange = null;
    this.generation = 0;
    this.startSeq = 0;
  }

  get status() {
    return {
      login_pending: Boolean(this.pending),
      login_expires_at: this.pending?.expiresAt ?? null
    };
  }

  async start({ callbackPort } = {}) {
    const seq = ++this.startSeq;
    const pending = await this.cloud.createAuthorization(callbackPort);
    if (seq === this.startSeq) {
      this.generation += 1;
      this.pending = pending;
    }
    return pending;
  }

  cancel() {
    this.generation += 1;
    this.startSeq += 1;
    this.pending = null;
  }

  complete(handoffCode) {
    if (!handoffCode || typeof handoffCode !== 'string') {
      return Promise.reject(new CherryCloudError('Missing handoff_code (or callback URL containing handoff_code)', { status: 400 }));
    }
    const pending = this.pending;
    if (!pending) {
      return Promise.reject(new CherryCloudError('No pending login. Start one with POST /admin/login/start first.', { status: 400 }));
    }
    if (Date.parse(pending.expiresAt) <= Date.now()) {
      if (this.pending === pending) {
        this.pending = null;
        this.generation += 1;
      }
      return Promise.reject(new CherryCloudError('Login authorization has expired. Start a new one.', { status: 400 }));
    }

    if (this.exchange) {
      if (this.exchange.handoffCode === handoffCode) return this.exchange.promise;
      return Promise.reject(new CherryCloudError('Another login exchange is already in progress', {
        status: 409,
        code: 'LOGIN_EXCHANGE_IN_PROGRESS'
      }));
    }

    const generation = this.generation;
    const run = (async () => {
      const exchanged = await this.cloud.exchangeAuthorization(pending, handoffCode);
      if (this.generation !== generation) {
        if (!this.pending) this.cloud.clearSession();
        throw new CherryCloudError('Login was superseded by a newer login or logout. Please try again.', {
          status: 409,
          code: 'LOGIN_SUPERSEDED'
        });
      }
      if (this.pending === pending) this.pending = null;
      return exchanged;
    })();
    const tracked = run.finally(() => {
      if (this.exchange?.promise === tracked) this.exchange = null;
    });
    this.exchange = { handoffCode, promise: tracked };
    return tracked;
  }
}