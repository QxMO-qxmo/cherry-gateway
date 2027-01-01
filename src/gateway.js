import crypto from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';
import { createIdempotencyKey } from './crypto.js';
import { CherryCloudError, RefreshError, SessionRequiredError } from './cloud.js';
import { extractHandoffCode, LoginCoordinator } from './loginFlow.js';
import { ADMIN_PAGE_HTML } from './adminPage.js';

const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;
const BODY_READ_TIMEOUT_MS = 60_000;
const MAX_ERROR_BODY_READ_BYTES = 512 * 1024;

const HOP_BY_HOP_AND_AUTH = new Set([
  'authorization',
  'connection',
  'content-encoding',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-api-key',
  'accept-encoding'
]);

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, x-api-key, anthropic-version, anthropic-beta, idempotency-key, x-request-id',
  'access-control-max-age': '86400'
};

const ADMIN_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join('; ');

const INFERENCE_ROUTES = {
  '/v1/chat/completions': {
    format: 'openai',
    upstreamPath: '/v1/chat/completions',
    endpointType: 'openai-chat-completions'
  },
  '/v1/messages': {
    format: 'anthropic',
    upstreamPath: '/v1/messages',
    endpointType: 'anthropic-messages'
  },
  '/v1/messages/count_tokens': {
    format: 'anthropic',
    upstreamPath: '/v1/messages/count_tokens',
    endpointType: 'anthropic-messages'
  }
};

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...CORS_HEADERS,
    ...extraHeaders
  });
  res.end(body);
}

function defaultErrorType(format, status, explicitType) {
  if (explicitType) return explicitType;
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return format === 'anthropic' ? 'not_found_error' : 'invalid_request_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

function sendError(res, format, status, message, options = {}) {
  if (res.writableEnded || res.destroyed) return;
  const extraHeaders = options.headers ? { ...options.headers } : {};
  if (options.closeConnection) extraHeaders.connection = 'close';
  const type = defaultErrorType(format, status, options.type);
  if (format === 'anthropic') {
    sendJson(res, status, { type: 'error', error: { type, message } }, extraHeaders);
  } else {
    sendJson(
      res,
      status,
      { error: { message, type, param: null, code: options.code ?? null } },
      extraHeaders
    );
  }
}

function timingSafeEqualText(a, b) {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function extractApiKey(req) {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string') {
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) return xApiKey.trim();
  return null;
}

function forwardedHeaders(req, extra = {}) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_AND_AUTH.has(lower)) continue;
    if (lower === 'idempotency-key') continue;
    headers.set(lower, Array.isArray(value) ? value.join(', ') : value);
  }
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return headers;
}

function readBody(req, maxBytes, timeoutMs = BODY_READ_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => {
      fail(new CherryCloudError('Request body read timed out', { status: 408, code: 'request_timeout' }));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(error);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new CherryCloudError('Request body too large', { status: 413, code: 'payload_too_large' }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error) => fail(error);
    const onAborted = () => fail(new CherryCloudError('Request aborted by client', { status: 400, code: 'request_aborted' }));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function parseJsonBody(buffer) {
  try {
    const value = JSON.parse(buffer.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function parseJsonObjectOrEmpty(buffer) {
  if (buffer.length === 0) return {};
  return parseJsonBody(buffer);
}

function relayUpstream(res, upstream) {
  if (res.writableEnded || res.destroyed) return Promise.resolve();
  const headers = {};
  for (const name of ['content-type', 'cache-control', 'cherry-error-code', 'retry-after', 'request-id', 'x-request-id']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  headers['cache-control'] = headers['cache-control'] || 'no-store';
  Object.assign(headers, CORS_HEADERS);
  res.writeHead(upstream.status, headers);
  res.flushHeaders?.();
  if (!upstream.body) {
    res.end();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const stream = Readable.fromWeb(upstream.body);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      res.off('close', onClose);
      resolve();
    };
    const onError = (error) => {
      res.destroy(error);
    };
    const onClose = () => {
      stream.destroy();
      finish();
    };
    stream.on('error', onError);
    res.on('close', onClose);
    stream.pipe(res);
  });
}

function pickUpstreamErrorHeaders(upstream) {
  const headers = {};
  for (const name of ['cherry-error-code', 'retry-after', 'request-id']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

async function relayOrNormalizeError(res, upstream, format) {
  const contentType = upstream.headers.get('content-type') || '';
  if (upstream.status < 400 || !contentType.includes('application/json')) {
    await relayUpstream(res, upstream);
    return;
  }

  let text = '';
  try {
    text = await upstream.text();
  } catch {
    if (!res.writableEnded && !res.destroyed) {
      sendError(res, format, upstream.status, `Upstream returned HTTP ${upstream.status}`, {
        headers: pickUpstreamErrorHeaders(upstream)
      });
    }
    return;
  }

  let message = text.slice(0, 500).trim() || `Upstream returned HTTP ${upstream.status}`;
  let type;
  let code = upstream.headers.get('cherry-error-code');
  try {
    const parsed = JSON.parse(text.slice(0, MAX_ERROR_BODY_READ_BYTES));
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.error?.message === 'string' && parsed.error.message) message = parsed.error.message;
      else if (typeof parsed.message === 'string' && parsed.message) message = parsed.message;
      if (typeof parsed.error?.type === 'string') type = parsed.error.type;
      if (!code && (typeof parsed.error?.code === 'string' || typeof parsed.error?.code === 'number')) {
        code = String(parsed.error.code);
      }
    } else if (typeof parsed === 'string' && parsed) {
      message = parsed;
    }
  } catch {
    // non-JSON body despite content-type: wrap snippet in the protocol error envelope
  }

  sendError(res, format, upstream.status, message, {
    type,
    code: code || undefined,
    headers: pickUpstreamErrorHeaders(upstream)
  });
}

function isAuthSessionError(error) {
  return error instanceof SessionRequiredError || (error instanceof RefreshError && [400, 401, 403].includes(error.status));
}

export function createGatewayServer(options = {}) {
  const { cloud, apiKey, config = {} } = options;
  const logger = options.logger || console;
  const modelPrefix = options.modelPrefix ?? config.modelPrefix ?? 'cherryai-subscription:';
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const inferenceFirstByteTimeoutMs = config.inferenceFirstByteTimeoutMs ?? 120_000;
  const publicCallback = Boolean(config.publicCallback);
  const accessLog = config.accessLog !== false;
  const loginFlow = new LoginCoordinator(cloud);

  const loginStatusPayload = async () => {
    const signedIn = cloud.isSignedIn();
    let models = [];
    let modelDetails = [];
    if (signedIn) {
      try {
        const list = await cloud.getEntitledModels();
        modelDetails = list.map((model) => ({
          id: modelPrefix + model.id,
          upstream_id: model.id,
          display_name: model.display_name,
          endpoint_type: model.endpoint_type,
          context_window: model.context_window,
          quota_exhausted: Boolean(model.quota_exhausted)
        }));
        models = modelDetails.map((model) => model.id);
      } catch (error) {
        logger.warn?.(`Could not load model list for status: ${error?.message || error}`);
      }
    }
    return {
      signed_in: signedIn,
      account: cloud.session?.displayName ?? null,
      account_id: cloud.session?.accountId ?? null,
      session_expires_at: cloud.session?.sessionExpiresAt ? new Date(cloud.session.sessionExpiresAt).toISOString() : null,
      models,
      model_details: modelDetails,
      public_callback: publicCallback,
      ...loginFlow.status
    };
  };

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const incomingRequestId = req.headers['x-request-id'];
    const requestId = typeof incomingRequestId === 'string' && incomingRequestId.length <= 128
      ? incomingRequestId
      : crypto.randomUUID();
    res.setHeader('x-request-id', requestId);

    res.on('finish', () => {
      if (!accessLog) return;
      if ((pathname === '/healthz' || pathname === '/health') && res.statusCode < 400) return;
      logger.info?.(
        `request id=${requestId} method=${req.method} path=${pathname} status=${res.statusCode} ms=${Date.now() - startedAt}`
      );
    });

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/health')) {
      sendJson(res, 200, {
        ok: true,
        signed_in: cloud.isSignedIn(),
        uptime_seconds: Math.floor(process.uptime())
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/') {
      sendJson(res, 200, { name: 'cherry-gateway', ok: true, admin: '/admin' });
      return;
    }

    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
      const body = Buffer.from(ADMIN_PAGE_HTML, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': body.length,
        'cache-control': 'no-store',
        'content-security-policy': ADMIN_CSP,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY'
      });
      res.end(body);
      return;
    }

    if (pathname === '/cloud-auth/callback') {
      if (!publicCallback || req.method !== 'GET') {
        sendJson(res, 404, { error: { message: 'Not found' } });
        return;
      }
      try {
        const pending = loginFlow.pending;
        if (!pending) throw new CherryCloudError('No pending login', { status: 400 });
        const authorizationId = url.searchParams.get('authorization_id');
        const callbackState = url.searchParams.get('state');
        if (authorizationId !== pending.authorizationId || callbackState !== pending.state) {
          throw new CherryCloudError('Callback does not match the pending authorization', { status: 400 });
        }
        if (url.searchParams.has('error')) {
          throw new CherryCloudError('Authorization was rejected', { status: 400 });
        }
        const handoffCode = url.searchParams.get('handoff_code');
        if (!handoffCode) throw new CherryCloudError('Callback is missing handoff_code', { status: 400 });
        await loginFlow.complete(handoffCode);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Cherry login complete. You can close this page.');
      } catch (error) {
        logger.warn?.(`Gateway loopback callback failed: ${error?.message || error}`);
        res.writeHead(error instanceof CherryCloudError && error.status ? error.status : 400, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end('Login incomplete. Please return to /admin and complete login again.');
      }
      return;
    }

    if (pathname.startsWith('/admin/')) {
      const presentedKey = extractApiKey(req);
      if (!presentedKey || !timingSafeEqualText(presentedKey, String(apiKey || ''))) {
        sendError(res, 'openai', 401, 'Invalid API key', { type: 'authentication_error', code: 'invalid_api_key' });
        return;
      }
      try {
        if (req.method === 'GET' && pathname === '/admin/status') {
          sendJson(res, 200, await loginStatusPayload());
          return;
        }

        if (req.method === 'POST' && pathname === '/admin/login/start') {
          const raw = await readBody(req, maxBodyBytes);
          const body = parseJsonObjectOrEmpty(raw);
          if (!body) {
            sendError(res, 'openai', 400, 'Request body must be a JSON object');
            return;
          }
          let requestedPort = server.address()?.port;
          if (body.callback_port !== undefined && body.callback_port !== null) {
            const port = Number(body.callback_port);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
              sendError(res, 'openai', 400, 'callback_port must be an integer between 1 and 65535');
              return;
            }
            requestedPort = port;
          }
          const pending = await loginFlow.start({ callbackPort: requestedPort });
          sendJson(res, 200, {
            authorization_url: pending.authorizationUrl,
            expires_at: pending.expiresAt,
            callback_port: requestedPort,
            public_callback: publicCallback,
            hint: 'Open authorization_url in a browser, then paste the final callback URL into /admin/login/complete (or the /admin page).'
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/admin/login/complete') {
          const raw = await readBody(req, maxBodyBytes);
          const body = parseJsonBody(raw);
          if (!body) {
            sendError(res, 'openai', 400, 'Request body must be a JSON object');
            return;
          }
          let handoffCode;
          try {
            handoffCode = extractHandoffCode(body, loginFlow.pending);
          } catch (error) {
            sendError(res, 'openai', error?.status || 400, error?.message || String(error));
            return;
          }
          if (!handoffCode) {
            sendError(res, 'openai', 400, 'Missing handoff_code (or callback URL containing handoff_code)');
            return;
          }
          await loginFlow.complete(handoffCode);
          sendJson(res, 200, { ok: true, ...(await loginStatusPayload()) });
          return;
        }

        if (req.method === 'POST' && pathname === '/admin/logout') {
          loginFlow.cancel();
          cloud.clearSession();
          sendJson(res, 200, { ok: true, ...(await loginStatusPayload()) });
          return;
        }

        sendJson(res, 404, { error: { message: `Unknown admin endpoint: ${req.method} ${pathname}` } });
      } catch (error) {
        logger.error(`Admin request failed: ${req.method} ${pathname}: ${error?.stack || error}`);
        const status = error instanceof CherryCloudError && error.status ? error.status : 502;
        sendError(res, 'openai', status, error instanceof Error ? error.message : String(error), {
          code: error?.code ?? 'admin_error'
        });
      }
      return;
    }

    const isModels = pathname === '/v1/models';
    const route = INFERENCE_ROUTES[pathname];
    if (!isModels && !route) {
      const fallbackFormat = pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai';
      sendError(res, fallbackFormat, 404, `Unknown endpoint: ${req.method} ${pathname}`, {
        code: 'not_found'
      });
      return;
    }

    const format = route ? route.format : 'openai';
    const presentedKey = extractApiKey(req);
    if (!presentedKey || !timingSafeEqualText(presentedKey, String(apiKey || ''))) {
      sendError(res, format, 401, 'Invalid API key', { type: 'authentication_error', code: 'invalid_api_key' });
      return;
    }

    if (!cloud.isSignedIn()) {
      sendError(
        res,
        format,
        503,
        'Cherry account is not signed in. Open /admin to sign in, or call POST /admin/login/start and POST /admin/login/complete with your API key.',
        { type: 'authentication_error', code: 'not_signed_in' }
      );
      return;
    }

    let clientClosed = false;
    let controller = null;
    try {
      if (isModels) {
        if (req.method !== 'GET') {
          sendError(res, 'openai', 405, `Method ${req.method} not allowed for ${pathname}`);
          return;
        }
        const models = await cloud.getEntitledModels();
        const created = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          object: 'list',
          data: models.map((model) => ({
            id: `${modelPrefix}${model.id}`,
            object: 'model',
            created,
            owned_by: 'cherryai-subscription',
            name: model.display_name,
            display_name: model.display_name,
            context_length: model.context_window,
            max_output_tokens: model.max_output_tokens,
            capabilities: model.capabilities,
            endpoint_type: model.endpoint_type,
            quota_exhausted: Boolean(model.quota_exhausted)
          }))
        });
        return;
      }

      if (req.method !== 'POST') {
        sendError(res, format, 405, `Method ${req.method} not allowed for ${pathname}`);
        return;
      }

      const raw = await readBody(req, maxBodyBytes);
      const body = parseJsonBody(raw);
      if (!body) {
        sendError(res, format, 400, 'Request body must be a valid JSON object');
        return;
      }
      if (typeof body.model !== 'string' || !body.model) {
        sendError(res, format, 400, 'Missing required field: model');
        return;
      }

      const apiModelId = body.model.startsWith(modelPrefix) ? body.model.slice(modelPrefix.length) : body.model;
      const model = await cloud.resolveEntitledModel(apiModelId);
      if (!model) {
        sendError(res, format, 404, `Model "${body.model}" is not available for this Cherry account`, {
          type: format === 'anthropic' ? 'not_found_error' : 'invalid_request_error',
          code: 'model_not_found'
        });
        return;
      }
      if (route.endpointType && model.endpoint_type && model.endpoint_type !== route.endpointType) {
        sendError(
          res,
          format,
          400,
          `Model "${apiModelId}" does not support ${pathname} (endpoint type: ${model.endpoint_type})`,
          { code: 'model_endpoint_mismatch' }
        );
        return;
      }

      const upstreamBody = JSON.stringify({ ...body, model: apiModelId });
      const extraHeaders = { 'content-type': 'application/json' };
      if (format === 'anthropic') {
        extraHeaders['anthropic-version'] = typeof req.headers['anthropic-version'] === 'string'
          ? req.headers['anthropic-version']
          : '2023-06-01';
      }
      const headers = forwardedHeaders(req, extraHeaders);
      const idempotencyKey = typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key']
        ? req.headers['idempotency-key']
        : createIdempotencyKey();

      controller = new AbortController();
      let firstByteTimer = null;
      const onResponseClose = () => {
        if (!res.writableEnded) {
          clientClosed = true;
          controller.abort();
        }
      };
      res.on('close', onResponseClose);

      try {
        if (inferenceFirstByteTimeoutMs > 0) {
          firstByteTimer = setTimeout(() => {
            const timeoutError = new Error(`Upstream first-byte timeout after ${inferenceFirstByteTimeoutMs}ms`);
            timeoutError.name = 'TimeoutError';
            controller.abort(timeoutError);
          }, inferenceFirstByteTimeoutMs);
          firstByteTimer.unref?.();
        }

        const upstream = await cloud.authenticatedFetch(
          route.upstreamPath,
          { method: 'POST', headers, body: upstreamBody, signal: controller.signal },
          { idempotencyKey, inference: true }
        );

        if (firstByteTimer) {
          clearTimeout(firstByteTimer);
          firstByteTimer = null;
        }

        await relayOrNormalizeError(res, upstream, format);
      } finally {
        if (firstByteTimer) clearTimeout(firstByteTimer);
        res.off('close', onResponseClose);
      }
    } catch (error) {
      if (clientClosed || res.writableEnded) return;
      const cause = error?.cause ? ` | cause: ${error.cause.code || ''} ${error.cause.message || error.cause}` : '';
      logger.error(`Gateway request failed: ${req.method} ${pathname}: ${error?.stack || error}${cause}`);
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }

      if (isAuthSessionError(error)) {
        sendError(
          res,
          format,
          401,
          'Cherry Cloud session is unavailable or expired. Sign in again via /admin (or POST /admin/login/start and POST /admin/login/complete).',
          {
            type: 'authentication_error',
            code: error instanceof SessionRequiredError ? 'session_required' : 'session_expired'
          }
        );
        return;
      }
      if (error instanceof RefreshError) {
        sendError(res, format, 502, 'Cherry Cloud session refresh is temporarily unavailable. Please retry in a moment.', {
          type: 'api_error',
          code: 'refresh_failed'
        });
        return;
      }
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        sendError(res, format, 504, 'Upstream request timed out (set CHERRY_GATEWAY_INFERENCE_FIRST_BYTE_TIMEOUT_MS to adjust).', {
          type: 'api_error',
          code: 'upstream_timeout'
        });
        return;
      }

      const status = error instanceof CherryCloudError && error.status ? error.status : 502;
      const message = error instanceof Error ? error.message : String(error);
      sendError(res, format, status, message, {
        type: status === 413 ? 'invalid_request_error' : undefined,
        code: error?.code ?? 'upstream_error',
        closeConnection: status === 413 || status === 408
      });
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.requestTimeout = 0;
  server.timeout = 0;
  server.loginFlow = loginFlow;
  return server;
}