import path from 'node:path';

function positiveInt(value, fallback, allowZero = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) && (allowZero ? num >= 0 : num > 0) ? Math.floor(num) : fallback;
}

function booleanFlag(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

export function loadConfig(env = process.env) {
  return {
    dataDir: path.resolve(env.CHERRY_GATEWAY_DATA_DIR || './data'),
    host: env.CHERRY_GATEWAY_HOST || '0.0.0.0',
    port: positiveInt(env.CHERRY_GATEWAY_PORT, 23333, true),
    cloudOrigin: env.CHERRY_CLOUD_ORIGIN || 'https://cloud.cherryai.com.cn',
    modelPrefix: env.CHERRY_GATEWAY_MODEL_PREFIX || 'cherryai-subscription:',
    apiKeyEnv: env.CHERRY_GATEWAY_API_KEY || '',
    clientVersion: env.CHERRY_CLIENT_VERSION || '2.2.9',
    logLevel: env.CHERRY_GATEWAY_LOG || 'info',
    maxBodyBytes: positiveInt(env.CHERRY_GATEWAY_MAX_BODY_BYTES, 64 * 1024 * 1024),
    controlTimeoutMs: positiveInt(env.CHERRY_CLOUD_CONTROL_TIMEOUT_MS, 30_000),
    modelCacheTtlMs: positiveInt(env.CHERRY_GATEWAY_MODEL_CACHE_TTL_MS, 60_000),
    inferenceFirstByteTimeoutMs: positiveInt(env.CHERRY_GATEWAY_INFERENCE_FIRST_BYTE_TIMEOUT_MS, 120_000),
    publicCallback: booleanFlag(env.CHERRY_GATEWAY_PUBLIC_CALLBACK, false),
    accessLog: booleanFlag(env.CHERRY_GATEWAY_ACCESS_LOG, true),
    printApiKey: booleanFlag(env.CHERRY_GATEWAY_PRINT_API_KEY, false)
  };
}