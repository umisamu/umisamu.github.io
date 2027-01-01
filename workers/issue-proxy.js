/**
 * umisamu.me「站内留言 → GitHub Issue + 邮件通知」代理（Cloudflare Worker）
 *
 * 作用：站点是纯静态的，不能把 GitHub token 放前端。
 *      这个 Worker 把留言用站长的 token（secret GITHUB_TOKEN）创建成 GitHub issue，
 *      同时（可选）用 Resend 给站长发一封邮件通知（secret RESEND_API_KEY，可选 NOTIFY_EMAIL / MAIL_FROM）。
 *
 * Secrets（Worker → Settings → Variables and Secrets）：
 *   - GITHUB_TOKEN    （必填）GitHub 账号 umisamu 的 Fine-grained token，权限 Issues: Read and write
 *   - RESEND_API_KEY  （可选）resend.com 的 API Key；不配则只建 issue、不发邮件
 *   - NOTIFY_EMAIL    （可选）收件邮箱，默认 umisamu@outlook.com
 *   - MAIL_FROM       （可选）发件地址，默认 onboarding@resend.dev（Resend 测试发件域，只能发到注册邮箱）
 *
 * 行为：
 *   - 建 issue 成功：返回 200 { ok:true, issue, url, emailed }
 *   - 若配了邮件：即使 GitHub 建 issue 失败，只要邮件发出去也返回 200（留言不丢，邮件里注明 issue 失败原因）
 *   - 两者都失败：返回 502（前端显示失败原因）
 *
 * 路由：挂在同域 umisamu.me/msg-api* 下（国内访问不到 workers.dev，同域路由避免跨域与封锁问题）。
 *   - 留言内容上限 2000 字，标题为「[站内留言] 称呼」；不收联系方式（issue 是公开的）
 */

const ALLOWED = ['https://umisamu.me', 'https://www.umisamu.me', 'https://umisamu.github.io'];
const REPO = 'umisamu/umisamu.github.io';
const DEFAULT_TO = 'umisamu@outlook.com';
const DEFAULT_FROM = 'onboarding@resend.dev';

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ 'content-type': 'application/json' }, cors)
  });
}

function oneLine(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

function bjTime() {
  try { return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (北京时间)'; }
  catch (e) { return new Date().toISOString(); }
}

async function createIssue(env, name, message, page, lang) {
  const body = [
    '**称呼**：' + (name || '匿名'),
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
    return { ok: false, status: r.status, detail: t.slice(0, 200) };
  }
  const j = await r.json();
  return { ok: true, number: j.number, url: j.html_url };
}

async function sendMail(env, name, message, page, lang, gh) {
  const key = env.RESEND_API_KEY || '';
  if (!key) return { ok: false, skipped: true };
  const to = env.NOTIFY_EMAIL || DEFAULT_TO;
  const from = env.MAIL_FROM || DEFAULT_FROM;
  const subjMsg = oneLine(message).slice(0, 30);
  const subject = '[umisamu 留言] ' + (name || '匿名') + (subjMsg ? '：' + subjMsg : '');

  const lines = [
    '你在网站 umisamu.me 收到了一条新留言：',
    '',
    '称呼：' + (name || '匿名'),
    '语言：' + (lang || '—'),
    '时间：' + bjTime(),
    '来自页面：' + (page || '—'),
    '',
    '留言内容：',
    message,
    '',
    '---'
  ];
  if (gh && gh.ok) {
    lines.push('已同步建为 GitHub issue #' + gh.number + '：' + gh.url);
    lines.push('（要关闭这条留言，点上面的链接进 issue 页点 Close issue）');
  } else if (gh) {
    lines.push('注意：GitHub issue 创建失败（' + gh.status + ' ' + oneLine(gh.detail) + '），留言已通过本邮件送达。');
  }

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + key,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ from: from, to: [to], subject: subject, text: lines.join('\n') })
  });

  if (!r.ok) {
    const t = await r.text();
    return { ok: false, status: r.status, detail: t.slice(0, 200) };
  }
  return { ok: true };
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
    const message = String(data.message || '').trim().slice(0, 2000);
    const page = String(data.page || '').slice(0, 300);
    const lang = String(data.lang || '').slice(0, 12);
    if (!message) return json({ error: 'empty message' }, 400, cors);

    const gh = await createIssue(env, name, message, page, lang).catch(function (e) {
      return { ok: false, status: 0, detail: String(e && e.message || e) };
    });
    const mail = await sendMail(env, name, message, page, lang, gh).catch(function (e) {
      return { ok: false, status: 0, detail: String(e && e.message || e) };
    });

    if (gh.ok) {
      return json({ ok: true, issue: gh.number, url: gh.url, emailed: !!mail.ok }, 200, cors);
    }
    if (mail.ok) {
      return json({ ok: true, issue: null, emailed: true, warning: 'github ' + gh.status }, 200, cors);
    }
    return json({ error: 'github ' + gh.status, detail: String(gh.detail || '').slice(0, 200), mailError: mail.skipped ? null : (mail.detail || mail.status || 'failed') }, 502, cors);
  }
};
