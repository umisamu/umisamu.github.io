/**
 * umisamu.me「站内留言 → GitHub Issue」代理（Cloudflare Worker）
 *
 * 作用：站点是纯静态的，不能把 GitHub token 放前端。
 *      这个 Worker 帮你把留言用站长的 token（环境变量 secret GITHUB_TOKEN）创建成 GitHub issue。
 *
 * 部署步骤（免费）：
 *   1. 打开 https://dash.cloudflare.com → Workers & Pages → Create → Create Worker
 *   2. 名字随意（如 umisamu-msg），把本文件内容粘进去 → Deploy
 *   3. 该 Worker → Settings → Variables and Secrets → Add → 类型 Secret：
 *        变量名 GITHUB_TOKEN
 *        值：GitHub 账号 umisamu 的 Fine-grained token
 *            权限只需该仓库的 Issues: Read and write（不需要 Contents）
 *   4. 部署后得到一个 https://xxx.workers.dev 地址
 *   5. 在本地跑：python3 tools/set_msg_endpoint.py --url 'https://xxx.workers.dev'   （会把 12 页的 MSG_ENDPOINT 填上）
 *      然后 push。之后访客不用 GitHub 账号也能直接提交留言 → 自动变成 issue。
 *
 * 说明：
 *   - 只允许 https://umisamu.me 的跨域请求（CORS）
 *   - 留言内容上限 2000 字，标题为「[站内留言] 称呼」
 *   - 如果不想用 Worker：站点在 MSG_ENDPOINT 为空时自动回退为「打开预填的 GitHub new issue 页面」
 */

const ALLOWED = ['https://umisamu.me', 'https://www.umisamu.me'];
const REPO = 'umisamu/umisamu.github.io';

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ 'content-type': 'application/json' }, cors)
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allow = ALLOWED.includes(origin) ? origin : ALLOWED[0];
    const cors = {
      'access-control-allow-origin': allow,
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, OPTIONS',
      'vary': 'Origin'
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);

    let data;
    try { data = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, cors); }

    const name = String(data.name || '').trim().slice(0, 60);
    const contact = String(data.contact || '').trim().slice(0, 120);
    const message = String(data.message || '').trim().slice(0, 2000);
    const page = String(data.page || '').slice(0, 300);
    const lang = String(data.lang || '').slice(0, 12);
    if (!message) return json({ error: 'empty message' }, 400, cors);

    const body = [
      '**称呼**：' + (name || '匿名'),
      '**联系方式**：' + (contact || '—'),
      '',
      message,
      '',
      '---',
      '来自：' + page,
      '语言：' + (lang || '—'),
      '时间：' + new Date().toISOString()
    ].join('\n');

    const r = await fetch('https://api.github.com/repos/' + REPO + '/issues', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + env.GITHUB_TOKEN,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'umisamu-site-message-proxy'
      },
      body: JSON.stringify({ title: '[站内留言] ' + (name || '匿名'), body })
    });

    if (!r.ok) {
      const t = await r.text();
      return json({ error: 'github ' + r.status, detail: t.slice(0, 200) }, 502, cors);
    }
    const j = await r.json();
    return json({ ok: true, issue: j.number, url: j.html_url }, 200, cors);
  }
};
