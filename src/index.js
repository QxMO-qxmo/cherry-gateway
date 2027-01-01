#!/usr/bin/env node
import http from 'node:http';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { CredentialsStore, loadOrCreateApiKey, maskApiKey } from './store.js';
import { CherryCloudClient, CherryCloudError } from './cloud.js';
import { createGatewayServer } from './gateway.js';
import { parseCallbackInput } from './loginFlow.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);

function createCloud() {
  const store = new CredentialsStore(config.dataDir);
  const cloud = new CherryCloudClient({
    origin: config.cloudOrigin,
    store,
    dataDir: config.dataDir,
    logger,
    clientVersion: config.clientVersion,
    controlTimeoutMs: config.controlTimeoutMs,
    modelCacheTtlMs: config.modelCacheTtlMs
  });
  cloud.init();
  return cloud;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function tryOpenBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return true;
    }
    if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
  } catch {
    // ignore; the URL is printed anyway
  }
  return false;
}

async function commandLogin() {
  const cloud = createCloud();
  if (cloud.isSignedIn()) {
    logger.info(`Already signed in as ${cloud.session.displayName ?? cloud.session.accountId}. Run with --force to sign in again.`);
    if (!process.argv.includes('--force')) return;
    cloud.clearSession();
  }

  const state = { pending: null, settled: false };
  const completion = new Promise((resolve, reject) => {
    state.resolve = resolve;
    state.reject = reject;
  });

  let completionPromise = null;
  const complete = (handoffCode) => {
    if (completionPromise) return completionPromise;
    const run = (async () => {
      try {
        const exchanged = await cloud.exchangeAuthorization(state.pending, handoffCode);
        state.settled = true;
        state.resolve(exchanged);
      } catch (error) {
        if (error instanceof CherryCloudError && error.code === 'AUTHORIZATION_INVALID') {
          state.reject(error);
        } else {
          logger.error(`Login exchange failed: ${error?.message || error}`);
          logger.info('The authorization is still pending. You can paste the callback URL again.');
        }
      } finally {
        completionPromise = null;
      }
    })();
    completionPromise = run;
    return run;
  };

  const loopback = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || url.pathname !== '/cloud-auth/callback') {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    try {
      const authorizationId = url.searchParams.get('authorization_id');
      const callbackState = url.searchParams.get('state');
      if (!state.pending || authorizationId !== state.pending.authorizationId || callbackState !== state.pending.state) {
        throw new Error('Callback does not match the pending authorization');
      }
      if (url.searchParams.has('error')) {
        throw new Error(`Authorization error: ${url.searchParams.get('error')}`);
      }
      const handoffCode = url.searchParams.get('handoff_code');
      if (!handoffCode) throw new Error('Callback is missing handoff_code');
      await complete(handoffCode);
      if (!state.settled) throw new Error('Login exchange did not complete; please retry in the terminal');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<html><body><h2>Cherry 账号登录完成</h2><p>可以关闭此页面，回到终端查看结果。</p></body></html>');
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<html><body><h2>登录未完成</h2><pre>${escapeHtml(error?.message || error)}</pre></body></html>`);
    }
  });

  let rl = null;
  let timer = null;
  try {
    await new Promise((resolve, reject) => {
      loopback.once('error', reject);
      loopback.listen(0, '127.0.0.1', resolve);
    });
    const callbackPort = loopback.address().port;
    const pending = await cloud.createAuthorization(callbackPort);
    state.pending = pending;
    console.log('');
    console.log('请在浏览器中打开以下链接完成 Cherry 账号登录：');
    console.log('');
    console.log(`  ${pending.authorizationUrl}`);
    console.log('');
    console.log(`回调监听: http://127.0.0.1:${callbackPort}/cloud-auth/callback`);
    console.log('如果浏览器跳转后提示无法访问（例如网关运行在 NAS/容器里），');
    console.log('请复制浏览器地址栏里的完整回调链接，粘贴到此处并回车。');
    console.log('');

    if (process.argv.includes('--open') || process.env.CHERRY_OPEN_BROWSER === '1') {
      tryOpenBrowser(pending.authorizationUrl);
    }

    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on('line', (line) => {
      if (state.settled) return;
      try {
        const parsed = parseCallbackInput(line, state.pending);
        if (parsed?.handoffCode) complete(parsed.handoffCode);
      } catch (error) {
        logger.error(error?.message || String(error));
      }
    });

    const expiresAt = Date.parse(pending.expiresAt);
    const timeoutMs = Math.max(30_000, Math.min(expiresAt - Date.now(), 15 * 60_000));
    timer = setTimeout(() => state.reject(new Error('Login timed out')), timeoutMs);
    timer.unref?.();
    await completion;
  } catch (error) {
    logger.error(`Login failed: ${error?.message || error}`);
    process.exitCode = 1;
    return;
  } finally {
    if (timer) clearTimeout(timer);
    if (rl) rl.close();
    loopback.close();
    loopback.closeAllConnections?.();
  }

  const session = cloud.session;
  console.log('');
  console.log(`登录成功：${session.displayName ?? session.accountId}`);
  console.log(`  账号 ID: ${session.accountId}`);
  console.log(`  会话到期: ${new Date(session.sessionExpiresAt).toISOString()}`);
  try {
    const models = await cloud.getEntitledModels({ force: true });
    console.log(`  可用订阅模型 (${models.length}):`);
    for (const model of models) console.log(`    - ${config.modelPrefix}${model.id}  (${model.display_name})`);
  } catch (error) {
    logger.warn(`Signed in, but could not fetch the model list yet: ${error?.message || error}`);
  }
  console.log('');
}

async function commandStatus() {
  const cloud = createCloud();
  if (!cloud.isSignedIn()) {
    console.log('未登录。运行 `node src/index.js login` 完成 Cherry 账号登录。');
    process.exitCode = 1;
    return;
  }
  console.log(`已登录: ${cloud.session.displayName ?? cloud.session.accountId} (${cloud.session.accountId})`);
  console.log(`API 地址: ${cloud.session.apiOrigin}`);
  console.log(`会话到期: ${new Date(cloud.session.sessionExpiresAt).toISOString()}`);
  try {
    const models = await cloud.getEntitledModels({ force: true });
    console.log(`可用订阅模型 (${models.length}):`);
    for (const model of models) console.log(`  - ${config.modelPrefix}${model.id}  (${model.display_name})`);
  } catch (error) {
    console.log(`获取模型列表失败: ${error?.message || error}`);
    process.exitCode = 1;
  }
}

async function commandModels() {
  const cloud = createCloud();
  if (!cloud.isSignedIn()) {
    console.log('未登录。运行 `node src/index.js login` 完成 Cherry 账号登录。');
    process.exitCode = 1;
    return;
  }
  const models = await cloud.getEntitledModels({ force: true });
  for (const model of models) {
    console.log(`${config.modelPrefix}${model.id}\t${model.display_name}\t${model.context_window}\t${model.capabilities.join(',')}`);
  }
}

function commandLogout() {
  const cloud = createCloud();
  cloud.clearSession();
  console.log('已清除本地 Cherry 登录会话（保留设备密钥，避免在 Cherry 账号下累积重复设备）。');
}

function commandApiKey() {
  const apiKey = loadOrCreateApiKey(config.dataDir, config.apiKeyEnv);
  console.log(apiKey);
}

async function commandServe() {
  const cloud = createCloud();
  const apiKey = loadOrCreateApiKey(config.dataDir, config.apiKeyEnv);
  const server = createGatewayServer({ cloud, apiKey, logger, config });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });

  const address = server.address();
  const shownHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  console.log(`cherry-gateway 已启动: http://${shownHost}:${address.port}/v1`);
  console.log(`Web 管理页: http://${shownHost}:${address.port}/admin`);
  console.log(`API Key: ${config.printApiKey ? apiKey : maskApiKey(apiKey)}${config.printApiKey ? '' : '（已掩码，查看完整 Key：node src/index.js apikey）'}`);
  if (cloud.isSignedIn()) {
    console.log(`Cherry 账号: ${cloud.session.displayName ?? cloud.session.accountId}`);
  } else {
    console.log('尚未登录 Cherry 账号。打开上面的 /admin 管理页登录，或运行 node src/index.js login（运行中的服务会自动加载凭据）。');
  }

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    logger.info('Shutting down...');
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const command = process.argv[2] || 'serve';
const commands = {
  serve: commandServe,
  login: commandLogin,
  status: commandStatus,
  models: commandModels,
  logout: commandLogout,
  apikey: commandApiKey
};
const handler = commands[command];
if (!handler) {
  console.error(`Unknown command: ${command}`);
  console.error('Usage: node src/index.js <serve|login|status|models|logout|apikey>');
  process.exit(1);
}
await handler();
