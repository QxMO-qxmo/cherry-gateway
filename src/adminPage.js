export const ADMIN_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>cherry-gateway 管理页</title>
<style>
  :root { color-scheme: light dark; --bg: #f5f6f8; --card: #ffffff; --text: #1f2329; --muted: #646a73; --border: #dee0e3; --accent: #3370ff; --danger: #d83931; --ok: #14935a; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141618; --card: #1f2226; --text: #e8eaed; --muted: #9aa0a6; --border: #363a40; --accent: #4c88ff; } }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); line-height: 1.55; }
  main { max-width: 860px; margin: 24px auto; padding: 0 16px 48px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 16px; margin: 0 0 12px; }
  p.sub { color: var(--muted); font-size: 13px; margin: 0 0 20px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 18px; margin-bottom: 16px; }
  label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
  input[type="password"], input[type="text"], input[type="number"], textarea { width: 100%; padding: 9px 11px; border: 1px solid var(--border); border-radius: 6px; font-size: 14px; background: transparent; color: var(--text); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  textarea { min-height: 84px; resize: vertical; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
  button { border: 1px solid var(--border); background: transparent; color: var(--text); padding: 8px 14px; border-radius: 6px; font-size: 13px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { color: var(--danger); }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .kv { display: grid; grid-template-columns: 130px 1fr; gap: 6px 12px; font-size: 14px; }
  .kv .k { color: var(--muted); }
  .kv .v { word-break: break-all; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; border: 1px solid var(--border); }
  .badge.ok { color: var(--ok); border-color: var(--ok); }
  .badge.warn { color: #d97706; border-color: #d97706; }
  .banner { display: none; padding: 10px 12px; border-radius: 6px; font-size: 13px; margin-bottom: 14px; word-break: break-word; }
  .banner.err { display: block; background: rgba(216, 57, 49, .1); color: var(--danger); border: 1px solid rgba(216, 57, 49, .35); }
  .banner.ok { display: block; background: rgba(20, 147, 90, .1); color: var(--ok); border: 1px solid rgba(20, 147, 90, .35); }
  .muted { color: var(--muted); font-size: 13px; }
  code, a { word-break: break-all; }
  a { color: var(--accent); }
  ul.models { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
  ul.models li { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 13px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  details { margin-top: 10px; font-size: 13px; color: var(--muted); }
</style>
</head>
<body>
<main>
  <h1>cherry-gateway</h1>
  <p class="sub">Cherry 订阅无头 API 网关管理页（纯静态页面，所有请求都在浏览器本地携带你的 API Key 发出）</p>
  <div id="banner" class="banner"></div>

  <div class="card">
    <h2>1. 连接认证</h2>
    <label for="apiKey">网关 API Key（以 cs-sk- 开头）</label>
    <input id="apiKey" type="password" autocomplete="off" placeholder="粘贴你的 cs-sk-... API Key">
    <div class="row">
      <button id="connectBtn" class="primary">保存并连接</button>
      <label style="margin:0"><input id="rememberKey" type="checkbox"> 在本机浏览器记住 Key</label>
      <button id="clearKeyBtn" style="margin-left:auto">清除本机 Key</button>
    </div>
    <p class="muted" id="baseUrlInfo"></p>
  </div>

  <div class="card">
    <h2>账号与登录状态</h2>
    <div class="kv">
      <div class="k">登录状态</div><div class="v" id="stSigned">-</div>
      <div class="k">账号</div><div class="v" id="stAccount">-</div>
      <div class="k">会话到期</div><div class="v" id="stExpiry">-</div>
      <div class="k">可用模型数</div><div class="v" id="stModels">-</div>
    </div>
    <div class="row">
      <button id="refreshBtn">刷新状态</button>
      <button id="logoutBtn" class="danger">退出 Cherry 登录</button>
    </div>
  </div>

  <div class="card">
    <h2>浏览器授权登录 Cherry 账号</h2>
    <p class="muted">步骤：① 点击“开始授权”并在新窗口完成授权 → ② 浏览器跳转到 127.0.0.1 提示打不开是<b>正常现象</b> → ③ 复制地址栏完整 URL 粘贴到下方并点“完成登录”。</p>
    <div class="row">
      <button id="startLoginBtn" class="primary">开始授权</button>
      <span id="loginHint" class="muted"></span>
    </div>
    <div id="authBox" style="display:none; margin-top:12px;">
      <label>授权链接（也可直接点链接在新标签打开）</label>
      <div class="row" style="margin-top:0">
        <a id="authLink" href="#" target="_blank" rel="noopener noreferrer" style="flex:1"></a>
      </div>
      <div class="row">
        <button id="openAuthBtn" class="primary">在新窗口打开授权页</button>
        <button id="copyAuthBtn">复制授权链接</button>
      </div>
      <div style="margin-top:12px">
        <label for="callbackInput">回调链接 / handoff_code</label>
        <textarea id="callbackInput" placeholder="粘贴 http://127.0.0.1:.../cloud-auth/callback?... 完整链接"></textarea>
      </div>
      <div class="row">
        <button id="completeLoginBtn" class="primary">完成登录</button>
        <span id="authExpiry" class="muted"></span>
      </div>
      <details>
        <summary>高级选项（本地回调端口）</summary>
        <div style="margin-top:8px">
          <label for="callbackPort">自定义 callback_port（仅当你自己在对应端口监听了回调时需要）</label>
          <input id="callbackPort" type="number" min="1" max="65535" placeholder="留空使用默认端口">
        </div>
      </details>
    </div>
  </div>

  <div class="card">
    <h2>可用模型与客户端接入</h2>
    <div class="kv" style="margin-bottom:10px">
      <div class="k">OpenAI Base URL</div><div class="v" id="clientBaseUrl"></div>
    </div>
    <div class="row" style="margin-top:0; margin-bottom:12px">
      <button id="copyBaseBtn">复制 Base URL</button>
      <button id="reloadModelsBtn">刷新模型列表</button>
    </div>
    <ul id="modelList" class="models"></ul>
  </div>
</main>
<script>
(function () {
  var keyInput = document.getElementById('apiKey');
  var banner = document.getElementById('banner');
  var currentAuthUrl = '';
  var STORAGE_KEY = 'cherry-gateway-api-key';

  try {
    keyInput.value = localStorage.getItem(STORAGE_KEY) || sessionStorage.getItem(STORAGE_KEY) || '';
  } catch (e) {}

  document.getElementById('clientBaseUrl').textContent = location.origin + '/v1';
  document.getElementById('baseUrlInfo').textContent = '客户端 Base URL：' + location.origin + '/v1';

  function showBanner(msg, ok) {
    banner.textContent = msg || '';
    banner.className = msg ? ('banner ' + (ok ? 'ok' : 'err')) : 'banner';
  }

  function getKey() {
    return keyInput.value.trim();
  }

  function api(path, method, body) {
    var headers = { 'Authorization': 'Bearer ' + getKey() };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(path, {
      method: method || 'GET',
      headers: headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var msg = (data && data.error && data.error.message) ? data.error.message : ('HTTP ' + res.status);
          var err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function saveKeyPref() {
    var remember = document.getElementById('rememberKey').checked;
    try {
      localStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem(STORAGE_KEY);
      if (getKey()) {
        if (remember) localStorage.setItem(STORAGE_KEY, getKey());
        else sessionStorage.setItem(STORAGE_KEY, getKey());
      }
    } catch (e) {}
  }

  function renderStatus(st) {
    var signedEl = document.getElementById('stSigned');
    signedEl.textContent = st.signed_in ? '已登录' : '未登录';
    signedEl.className = 'v badge ' + (st.signed_in ? 'ok' : 'warn');
    document.getElementById('stAccount').textContent = st.account || st.account_id || '-';
    document.getElementById('stExpiry').textContent = st.session_expires_at ? new Date(st.session_expires_at).toLocaleString() : '-';
    document.getElementById('stModels').textContent = Array.isArray(st.models) ? String(st.models.length) : '0';
    document.getElementById('authExpiry').textContent = st.login_pending && st.login_expires_at
      ? ('当前有一个待完成的登录，有效期至 ' + new Date(st.login_expires_at).toLocaleTimeString())
      : '';
    if (st.login_pending) document.getElementById('authBox').style.display = 'block';
  }

  function renderModels(list) {
    var ul = document.getElementById('modelList');
    ul.textContent = '';
    if (!list || !list.length) {
      var li = document.createElement('li');
      li.className = 'muted';
      li.textContent = '暂无模型（请先登录 Cherry 账号或刷新模型列表）';
      ul.appendChild(li);
      return;
    }
    list.forEach(function (m) {
      var li = document.createElement('li');
      var top = document.createElement('div');
      top.className = 'row';
      top.style.marginTop = '0';
      var code = document.createElement('code');
      code.textContent = m.id;
      code.style.flex = '1';
      var btn = document.createElement('button');
      btn.textContent = '复制模型名';
      btn.addEventListener('click', function () { copyText(m.id); });
      top.appendChild(code);
      top.appendChild(btn);
      var meta = document.createElement('div');
      meta.className = 'muted';
      meta.style.marginTop = '4px';
      meta.textContent = (m.display_name || '') + ' | endpoint: ' + (m.endpoint_type || '-') + ' | context: ' + (m.context_length || '-') + (m.quota_exhausted ? ' | 额度已用尽' : '');
      li.appendChild(top);
      li.appendChild(meta);
      ul.appendChild(li);
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showBanner('已复制：' + text, true); });
    } else {
      showBanner('浏览器不支持自动复制，请手动复制：' + text, false);
    }
  }

  function refreshAll() {
    if (!getKey()) { showBanner('请先输入 API Key', false); return; }
    saveKeyPref();
    return api('/admin/status').then(function (st) {
      renderStatus(st);
      return fetch('/v1/models', { headers: { 'Authorization': 'Bearer ' + getKey() } });
    }).then(function (res) {
      if (!res) return;
      return res.json().then(function (data) {
        if (res.ok) renderModels(data.data || []);
      });
    }).then(function () {
      showBanner('', true);
    }).catch(function (err) {
      showBanner(err.message || String(err), false);
    });
  }

  document.getElementById('connectBtn').addEventListener('click', refreshAll);
  document.getElementById('refreshBtn').addEventListener('click', refreshAll);
  document.getElementById('reloadModelsBtn').addEventListener('click', refreshAll);

  document.getElementById('clearKeyBtn').addEventListener('click', function () {
    keyInput.value = '';
    try { localStorage.removeItem(STORAGE_KEY); sessionStorage.removeItem(STORAGE_KEY); } catch (e) {}
    showBanner('已清除本机保存的 Key', true);
  });

  document.getElementById('logoutBtn').addEventListener('click', function () {
    if (!confirm('确定清除网关上的 Cherry 登录会话吗？')) return;
    api('/admin/logout', 'POST', {}).then(function (st) {
      renderStatus(st);
      renderModels([]);
      showBanner('已退出 Cherry 登录', true);
    }).catch(function (err) { showBanner(err.message, false); });
  });

  document.getElementById('startLoginBtn').addEventListener('click', function () {
    var payload = {};
    var cp = Number(document.getElementById('callbackPort').value);
    if (cp > 0) payload.callback_port = cp;
    var btn = document.getElementById('startLoginBtn');
    btn.disabled = true;
    api('/admin/login/start', 'POST', payload).then(function (res) {
      currentAuthUrl = res.authorization_url;
      document.getElementById('authBox').style.display = 'block';
      var link = document.getElementById('authLink');
      link.href = currentAuthUrl;
      link.textContent = currentAuthUrl;
      document.getElementById('authExpiry').textContent = '授权有效期至 ' + new Date(res.expires_at).toLocaleTimeString();
      showBanner('授权链接已生成，请在新窗口完成授权后回来粘贴回调链接', true);
    }).catch(function (err) {
      showBanner('发起登录失败：' + err.message, false);
    }).finally(function () { btn.disabled = false; });
  });

  document.getElementById('openAuthBtn').addEventListener('click', function () {
    if (currentAuthUrl) window.open(currentAuthUrl, '_blank', 'noopener');
  });

  document.getElementById('copyAuthBtn').addEventListener('click', function () {
    if (currentAuthUrl) copyText(currentAuthUrl);
  });

  document.getElementById('completeLoginBtn').addEventListener('click', function () {
    var val = document.getElementById('callbackInput').value.trim();
    if (!val) { showBanner('请先粘贴回调链接或 handoff_code', false); return; }
    var btn = document.getElementById('completeLoginBtn');
    btn.disabled = true;
    api('/admin/login/complete', 'POST', { url: val }).then(function (st) {
      document.getElementById('callbackInput').value = '';
      document.getElementById('authBox').style.display = 'none';
      renderStatus(st);
      showBanner('登录成功：' + (st.account || ''), true);
      refreshAll();
    }).catch(function (err) {
      showBanner('登录失败：' + err.message, false);
    }).finally(function () { btn.disabled = false; });
  });

  document.getElementById('copyBaseBtn').addEventListener('click', function () {
    copyText(location.origin + '/v1');
  });

  if (keyInput.value) refreshAll();
})();
</script>
</body>
</html>
`;