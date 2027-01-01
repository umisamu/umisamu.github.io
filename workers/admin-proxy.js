/**
 * umisamu.me 管理后台服务端（Cloudflare Worker）
 *
 * 作用：把「管理密码校验」和「GitHub token」从公开的 admin 页面挪到服务端。
 *      公开页面上不再有密码哈希、也不再有 GitHub token；改公告必须带着正确密码换来的会话 token。
 *
 * 部署步骤（免费）：
 *   1. https://dash.cloudflare.com → Workers & Pages → Create → Create Worker
 *      名字随意（如 umisamu-admin），把本文件内容粘进去 → Deploy
 *   2. 该 Worker → Settings → Variables and Secrets → 添加 Secret：
 *        ADMIN_PASSWORD  = 你的管理密码
 *        GITHUB_TOKEN    = GitHub 账号 umisamu 的 Fine-grained token
 *                          （只选仓库 umisamu/umisamu.github.io，权限 Contents: Read and write）
 *        SESSION_SECRET  = （可选）随机长字符串，用于给会话 token 签名；不填则用 ADMIN_PASSWORD 派生
 *   3. 部署后得到 https://xxx.workers.dev
 *   4. 打开 https://umisamu.me/admin/ → 在「后台服务地址」填这个 URL → 输入密码 → 进入
 *      （或者在本地跑 python3 tools/set_admin_api.py --url 'https://xxx.workers.dev' 把它预填进页面）
 *
 * 接口：
 *   POST /login     {password}           → {ok, token, exp}        （会话 24 小时）
 *   GET  /ann.json  Authorization: Bearer <token> → {ok, sha, ann}
 *   PUT  /ann.json  Authorization: Bearer <token> body=公告 JSON → {ok, commit, sha}
 */

const ALLOWED = ['https://umisamu.me', 'https://www.umisamu.me', 'http://localhost:8765', 'http://127.0.0.1:8765'];
const REPO = 'umisamu/umisamu.github.io';
const PATH = 'data/ann.json';
const BRANCH = 'main';
const TOKEN_TTL = 24 * 3600; // 秒

const enc = new TextEncoder();

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allow = ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return {
    'access-control-allow-origin': allow,
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
    'vary': 'Origin'
  };
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ 'content-type': 'application/json' }, cors)
  });
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
function b64encodeUtf8(str) {
  const bytes = enc.encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function b64decodeUtf8(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function safeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
function secretOf(env) {
  return env.SESSION_SECRET || ('umisamu|' + (env.ADMIN_PASSWORD || ''));
}

async function makeToken(env) {
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL;
  const sig = await hmacHex(secretOf(env), 'admin:' + exp);
  return { token: exp + '.' + sig, exp };
}
async function verifyToken(env, request) {
  const h = (request.headers.get('Authorization') || '').trim();
  const m = /^Bearer\s+(\d+)\.([0-9a-f]+)$/i.exec(h);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const sig = await hmacHex(secretOf(env), 'admin:' + exp);
  return safeEqual(sig, m[2].toLowerCase());
}
function ghHeaders(env) {
  return {
    'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'umisamu-admin-proxy'
  };
}

async function handle(request, env) {
  const cors = corsHeaders(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const url = new URL(request.url);
  let path = (url.pathname.replace(/\/+$/, '') || '/');
  // 兼容挂在同域 Worker 路由前缀下（umisamu.me/admin-api/* → 实际 path 带 /admin-api 前缀）
  if (path === '/admin-api' || path.startsWith('/admin-api/')) {
    path = path.slice('/admin-api'.length) || '/';
  }

  if (path === '/login') {
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);
    if (!env.ADMIN_PASSWORD) return json({ error: 'ADMIN_PASSWORD not set' }, 500, cors);
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, cors); }
    if (!safeEqual((body && body.password) || '', env.ADMIN_PASSWORD)) return json({ error: 'wrong password' }, 401, cors);
    const t = await makeToken(env);
    return json({ ok: true, token: t.token, exp: t.exp }, 200, cors);
  }

  // 以下接口都要登录
  if (!(await verifyToken(env, request))) return json({ error: 'unauthorized' }, 401, cors);
  if (!env.GITHUB_TOKEN) return json({ error: 'GITHUB_TOKEN not set' }, 500, cors);

  const api = 'https://api.github.com/repos/' + REPO + '/contents/' + PATH;

  if (path === '/ann.json' && request.method === 'GET') {
    const r = await fetch(api + '?ref=' + BRANCH, { headers: ghHeaders(env) });
    if (r.status === 404) return json({ ok: true, sha: null, ann: null }, 200, cors);
    if (!r.ok) return json({ error: 'github ' + r.status }, 502, cors);
    const j = await r.json();
    let ann = null;
    try { ann = JSON.parse(b64decodeUtf8(j.content)); } catch (e) { return json({ error: 'bad remote json' }, 502, cors); }
    return json({ ok: true, sha: j.sha, ann }, 200, cors);
  }

  if (path === '/ann.json' && request.method === 'PUT') {
    let ann;
    try { ann = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, cors); }
    if (!ann || !Array.isArray(ann.announcements)) return json({ error: 'bad payload' }, 400, cors);

    // 取当前 sha（有则带上，没有则新建）
    const cur = await fetch(api + '?ref=' + BRANCH, { headers: ghHeaders(env) });
    let sha = null;
    if (cur.ok) { const cj = await cur.json(); sha = cj.sha; }
    else if (cur.status !== 404) return json({ error: 'github ' + cur.status }, 502, cors);

    const v = (ann.announcements[0] && ann.announcements[0].version) || 'update';
    const content = b64encodeUtf8(JSON.stringify(ann, null, 2) + '\n');
    const body = { message: 'announcement: ' + v + ' 更新公告（/admin）', content, branch: BRANCH };
    if (sha) body.sha = sha;
    const put = await fetch(api, { method: 'PUT', headers: Object.assign(ghHeaders(env), { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
    if (!put.ok) {
      const t = await put.text();
      return json({ error: 'github ' + put.status, detail: t.slice(0, 200) }, 502, cors);
    }
    const pj = await put.json();
    return json({ ok: true, commit: pj.commit && pj.commit.sha, sha: pj.content && pj.content.sha }, 200, cors);
  }

  return json({ error: 'not found' }, 404, cors);
}

export default {
  async fetch(request, env) {
    return handle(request, env);
  }
};
