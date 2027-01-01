import crypto from 'node:crypto';

export const CLIENT_ID = 'cherry-studio';
export const CLIENT_SECRET = '5e09e5bdef86da0e7af95fad56cc16e920fcbf9914eb2b2eb2f8a57afb63f1bf';
export const MACHINE_CODE_KEY = 'cherry-studio:cloud-machine-code:v1';

export function toBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

export function createAuthorizationSecrets() {
  const state = toBase64Url(crypto.randomBytes(32));
  const codeVerifier = toBase64Url(crypto.randomBytes(32));
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { state, codeVerifier, codeChallenge };
}

export function createDeviceKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicDer = publicKey.export({ format: 'der', type: 'spki' });
  const privateDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  return {
    publicKey: Buffer.from(publicDer).subarray(-32).toString('base64url'),
    privateKey: Buffer.from(privateDer).toString('base64')
  };
}

export function createIdempotencyKey() {
  return toBase64Url(crypto.randomBytes(32));
}

export function computeMachineCode(platform, machineId) {
  const normalized = machineId.trim().toLowerCase().replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/.test(normalized) || /^(?:0+|f+)$/.test(normalized)) {
    throw new Error('A valid system machine ID is required for Cherry Cloud login');
  }
  return crypto
    .createHmac('sha256', MACHINE_CODE_KEY)
    .update(platform)
    .update('\0')
    .update(normalized)
    .digest('base64url');
}

export function createDeviceSignature({ privateKey, machineCode, method, requestTarget, body, idempotencyKey, now, requestId }) {
  const timestamp = Math.floor((now ?? Date.now()) / 1000).toString();
  const requestIdValue = requestId ?? crypto.randomUUID();
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const canonical = [
    'cherry-device-signature-v2',
    method.toUpperCase(),
    requestTarget,
    timestamp,
    requestIdValue,
    bodyHash,
    idempotencyKey ?? '',
    machineCode
  ].join('\n');
  const key = crypto.createPrivateKey({
    key: Buffer.from(privateKey, 'base64'),
    format: 'der',
    type: 'pkcs8'
  });
  const signature = crypto.sign(null, Buffer.from(canonical, 'utf8'), key).toString('base64url');
  return {
    'Cherry-Request-ID': requestIdValue,
    'Cherry-Timestamp': timestamp,
    'Cherry-Body-SHA256': bodyHash,
    'Cherry-Signature-Version': '2',
    'Cherry-Machine-Code': machineCode,
    'Cherry-Signature': signature
  };
}

export function clientSignature({ method, path, query = '', body = '' }) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const bodyString = typeof body === 'string' ? body : body ? JSON.stringify(body) : '';
  const signatureString = [method.toUpperCase(), path, query, CLIENT_ID, timestamp, bodyString].join('\n');
  const signature = crypto.createHmac('sha256', CLIENT_SECRET).update(signatureString).digest('hex');
  return {
    'X-Client-ID': CLIENT_ID,
    'X-Timestamp': timestamp,
    'X-Signature': signature
  };
}
