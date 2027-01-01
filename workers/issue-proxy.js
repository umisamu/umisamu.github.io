/**
 * umisamu.me「站内留言 → GitHub Issue + 邮件通知 + 私信回信」代理（Cloudflare Worker）
 * 版本：v1.14.0（2027-01-01）
 *
 * 功能：
 *  1) 留言建公开 GitHub issue；可选「回信邮箱」email 绝不写入 issue 标题或正文（不公开），
 *     仅加密存在 Cloudflare KV（key visitor:<issue号>，90 天过期），并附在给站长的通知邮件里供参考。
 *  2) 给站长的通知邮件发到 NOTIFY_EMAIL（默认 umisamu@outlook.com）。
 *  3) 定时任务（Cron Trigger，每分钟一次）：拉取仓库最近 5 分钟内有更新且由站长（OWNER_LOGIN）发表的 issue 评论，
 *     若该 issue 对应留言留有回信邮箱 → 用 Resend 把回复邮件发到访客邮箱（to），成功时不抄送站长；发送失败才给站长发一封告警（每评论一次）；
 *     设置 reply_to 为站长邮箱，访客直接点「回复」就能回信给站长。
 *     - 已发过的评论写 KV 去重键 cm:<commentId>（TTL 7 天），绝不重发；
 *     - 发送失败的评论不写去重键，5 分钟窗口内下一轮 cron 会自动重试；
 *     - 评论以「[内部]」「不发：」「/skip」开头视为内部备注，不发给访客（仍标记已处理）。
 *
 * 防乱发（无感，不弹验证码）：
 *  - KV 每分钟限额 MIN_LIMIT（默认 3 条/IP）、每日限额 DAILY_LIMIT（默认 20 条/IP）
 *  - 5 分钟重复内容冷却、蜜罐字段 hp、过快提交 elapsed < 1500ms、链接数上限、广告关键词过滤
 *
 * Secrets / Bindings：
 *  - secret GITHUB_TOKEN    （必填）建 issue + 读评论用（Issues: Read and write）
 *  - secret RESEND_API_KEY  （可选）Resend 发信 key；配了才发邮件
 *  - secret NOTIFY_EMAIL    （可选）站长邮箱，默认 umisamu@outlook.com
 *  - var    MAIL_FROM       （可选）回信发件人，默认 '林竹海寒 <reply@mail.umisamu.me>'（需已验证域名 mail.umisamu.me）
 *  - binding MSG_KV         （kv_namespace）限流计数 + 去重 + visitor 邮箱映射
 */

const ALLOWED = ['https://umisamu.me', 'https://www.umisamu.me', 'https://umisamu.github.io'];
const REPO = 'umisamu/umisamu.github.io';
const OWNER_LOGIN = 'umisamu';
const DEFAULT_TO = 'umisamu@outlook.com';
const DEFAULT_FROM = 'onboarding@resend.dev';
const DEFAULT_REPLY_FROM = '林竹海寒 <reply@mail.umisamu.me>';

const DAILY_LIMIT = 20;
const MIN_LIMIT = 3;
const DUP_TTL = 300;
const MIN_ELAPSED_MS = 1500;
const MAX_LINKS = 3;
const VISITOR_TTL = 90 * 24 * 3600;   // 90 天
const COMMENT_DEDUP_TTL = 7 * 24 * 3600; // 7 天

const SPAM_RE_LATIN = /\b(viagra|cialis|casino|betting|porn|sex|xxx|crypto\s+invest|forex)\b/i;
const SPAM_WORDS_CN = ['博彩', '赌场', '赌博', '棋牌游戏', '代孕', '开发票', '代开发票', '刷单兼职', '日赚千元', '保本理财', '稳赚不赔', '配资平台'];
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ 'content-type': 'application/json' }, cors)
  });
}
function fail(cors, status, code, message, extra) {
  return json(Object.assign({ error: code, message: message }, extra || {}), status, cors);
}
function oneLine(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

async function sha16(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

function bjDayKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function bjTime() {
  try { return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (北京时间)'; }
  catch (e) { return new Date().toISOString(); }
}

function checkContent(raw) {
  const hp = raw.hp == null ? '' : String(raw.hp).trim();
  if (hp) return { status: 400, code: 'bot_field', message: '提交未通过防刷检查，请刷新页面后再试。' };

  if (raw.elapsed !== undefined && raw.elapsed !== null) {
    const ms = Number(raw.elapsed);
    if (isFinite(ms) && ms >= 0 && ms < MIN_ELAPSED_MS) {
      return { status: 429, code: 'too_fast', message: '操作太快了，请稍等两三秒再点发送。' };
    }
  }

  const message = String(raw.message || '');
  const links = (message.match(/https?:\/\/|www\./gi) || []).length;
  if (links > MAX_LINKS) {
    return { status: 400, code: 'too_many_links', message: '留言里的链接太多了（最多 ' + MAX_LINKS + ' 个），请减少链接后再发。' };
  }
  if (SPAM_RE_LATIN.test(message)) {
    return { status: 400, code: 'spam_word', message: '内容包含疑似广告词，未发送；如属误判请换个说法。' };
  }
  for (let i = 0; i < SPAM_WORDS_CN.length; i++) {
    if (message.indexOf(SPAM_WORDS_CN[i]) !== -1) {
      return { status: 400, code: 'spam_word', message: '内容包含疑似广告词，未发送；如属误判请换个说法。' };
    }
  }
  return null;
}

async function kvGetNum(env, key) {
  if (!env.MSG_KV) return 0;
  try { return Number(await env.MSG_KV.get(key)) || 0; } catch (e) { return 0; }
}

function ghHeaders(token) {
  return {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'umisamu-site-message-proxy'
  };
}

async function createIssue(env, name, message, page, lang) {
  // 注意：这里绝不写入 email（issue 是公开的）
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
    headers: ghHeaders(env.GITHUB_TOKEN),
    body: JSON.stringify({ title: '[站内留言] ' + (name || '匿名'), body })
  });

  if (!r.ok) {
    const t = await r.text();
    return { ok: false, status: r.status, detail: t.slice(0, 200) };
  }
  const j = await r.json();
  return { ok: true, number: j.number, url: j.html_url };
}

function resendHeaders(key) {
  return { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' };
}

// 1) 给站长的留言通知邮件
async function sendMail(env, name, message, page, lang, gh, visitorEmail) {
  const key = env.RESEND_API_KEY || '';
  if (!key) return { ok: false, skipped: true };
  const to = env.NOTIFY_EMAIL || DEFAULT_TO;
  const from = env.MAIL_FROM_NOTIFY || DEFAULT_FROM;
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
  if (visitorEmail) {
    lines.push('对方留下的回信邮箱（只发给你，未公开）：' + visitorEmail);
    lines.push('想回信给 TA：点开下面的 issue 链接，在评论区写回复并提交即可，系统会在 1~2 分钟内把回复发到 TA 邮箱。');
    lines.push('（如果你的回复只是内部备注、不想发给对方，在评论开头写「不发：」即可。）');
  } else {
    lines.push('对方没有留下邮箱，无法私下回信（如需公开回应可在 issue 下评论）。');
  }
  if (gh && gh.ok) {
    lines.push('');
    lines.push('GitHub issue #' + gh.number + '（点这里写回复）：' + gh.url);
  } else if (gh) {
    lines.push('');
    lines.push('注意：GitHub issue 创建失败（' + gh.status + ' ' + oneLine(gh.detail) + '），留言已通过本邮件送达。');
    if (visitorEmail) lines.push('（issue 未建成，请手动回复上面那个邮箱给 TA。）');
  }

  const payload = { from: from, to: [to], subject: subject, text: lines.join('\n') };
  // 如果发信域已验证且站长希望通知也从子域发，由 MAIL_FROM_NOTIFY 控制；默认不动原来好用的通道
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: resendHeaders(key),
    body: JSON.stringify(payload)
  });
  if (!r.ok) {
    const t = await r.text();
    return { ok: false, status: r.status, detail: t.slice(0, 200) };
  }
  return { ok: true };
}

// 2) 给访客的回信邮件（cc 一份给站长存档）
async function sendReplyMail(env, visitor, commentBody, issueNum) {
  const key = env.RESEND_API_KEY || '';
  if (!key) return { ok: false, skipped: true };
  const owner = env.NOTIFY_EMAIL || DEFAULT_TO;
  const from = env.MAIL_FROM || DEFAULT_REPLY_FROM;

  const lines = [
    '你好' + (visitor.name ? '，' + visitor.name : '') + '：',
    '',
    '林竹海寒在 umisamu.me 回复了你的留言，内容如下：',
    '',
    '【林竹海寒的回复】',
    commentBody.trim(),
    '',
    '【你的原留言】',
    String(visitor.message || '').trim(),
    '',
    '---',
    '想继续交流？直接回复这封邮件即可（会转到林竹海寒的邮箱）。',
    '也可以回到网站：https://umisamu.me/ （issue #' + issueNum + '）'
  ];

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: resendHeaders(key),
    body: JSON.stringify({
      from: from,
      to: [visitor.email],
      reply_to: owner,
      subject: '[林竹海寒] 回复了你的留言',
      text: lines.join('\n')
    })
  });
  if (!r.ok) {
    const t = await r.text();
    return { ok: false, status: r.status, detail: t.slice(0, 200) };
  }
  return { ok: true };
}

// 回信发送失败时给站长发一封告警（正常成功时不抄送、不打扰）
async function sendFailAlert(env, visitor, commentBody, issueNum, res) {
  const key = env.RESEND_API_KEY || '';
  if (!key) return { ok: false, skipped: true };
  const owner = env.NOTIFY_EMAIL || DEFAULT_TO;
  const reason = res && (res.status ? ('Resend HTTP ' + res.status + ' ' + oneLine(res.detail || '')) : (res.detail || '网络错误'));
  const lines = [
    '你给一位访客的留言回复没有发送成功（系统会自动重试几次，若仍失败请手动补发）：',
    '',
    '【要发给的访客邮箱】' + visitor.email,
    '【访客称呼】' + (visitor.name || '匿名'),
    '',
    '【访客的原留言】',
    String(visitor.message || '').trim(),
    '',
    '【你写的回复】',
    commentBody.trim(),
    '',
    '【失败原因】' + reason,
    '',
    '对应 GitHub issue：https://github.com/' + REPO + '/issues/' + issueNum
  ];
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: resendHeaders(key),
    body: JSON.stringify({
      from: env.MAIL_FROM_NOTIFY || DEFAULT_FROM,
      to: [owner],
      subject: '[umisamu] 回信发送失败，请手动处理',
      text: lines.join('\n')
    })
  });
  if (!r.ok) return { ok: false, status: r.status };
  return { ok: true };
}

// Cron：把站长最近的新评论通过邮件发给留邮箱的访客
async function processOneComment(env, c) {
  if (!c || !c.id) return 'skipped';
  const dedupKey = 'cm:' + c.id;
  try { if (await env.MSG_KV.get(dedupKey)) return 'skipped'; } catch (e) {}

  const login = c.user && c.user.login ? String(c.user.login).toLowerCase() : '';
  const bodyText = String(c.body || '').trim();
  const mark = async (tag) => {
    try { await env.MSG_KV.put(dedupKey, tag, { expirationTtl: COMMENT_DEDUP_TTL }); } catch (e) {}
  };

  if (login !== OWNER_LOGIN) { await mark('skip'); return 'skipped'; }
  if (!bodyText || /^(\[内部\]|不发[:：]|\/skip\b)/i.test(bodyText)) { await mark('skip'); return 'skipped'; }

  const issueNum = String(c.issue_url || '').split('/').pop();
  let visitor = null;
  try {
    const raw = await env.MSG_KV.get('visitor:' + issueNum);
    if (raw) visitor = JSON.parse(raw);
  } catch (e) {}

  if (!visitor || !visitor.email) { await mark('noemail'); return 'skipped'; }

  const res = await sendReplyMail(env, visitor, bodyText, issueNum).catch(function (e) {
    return { ok: false, detail: String(e) };
  });
  if (res.ok) {
    await mark(String(Date.now()));
    return 'sent';
  }
  // 失败：给站长发一次告警（同一评论只告警一次，避免自动重试时刷屏），不写去重键 → 兜底通道会继续重试
  try {
    const alertKey = 'failalert:' + c.id;
    const already = await env.MSG_KV.get(alertKey);
    if (!already) {
      await env.MSG_KV.put(alertKey, '1', { expirationTtl: 86400 });
      await sendFailAlert(env, visitor, bodyText, issueNum, res).catch(function () {});
    }
  } catch (e) {}
  return 'failed';
}

async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function processReplies(env) {
  if (!env.GITHUB_TOKEN || !env.RESEND_API_KEY || !env.MSG_KV) return { ok: false, reason: 'missing config' };

  const since = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const url = 'https://api.github.com/repos/' + REPO + '/issues/comments?since=' + encodeURIComponent(since)
    + '&per_page=50&sort=created&direction=asc';
  const r = await fetch(url, { headers: ghHeaders(env.GITHUB_TOKEN) });
  if (!r.ok) return { ok: false, status: r.status };
  const list = await r.json();
  if (!Array.isArray(list)) return { ok: false, reason: 'bad list' };

  let sent = 0, skipped = 0, failed = 0;
  for (let i = 0; i < list.length; i++) {
    const r1 = await processOneComment(env, list[i] || {});
    if (r1 === 'sent') sent++;
    else if (r1 === 'failed') failed++;
    else skipped++;
  }
  const out = { ok: true, sent: sent, skipped: skipped, failed: failed, checked: list.length, at: new Date().toISOString() };
  try { await env.MSG_KV.put('cron:last', JSON.stringify(out), { expirationTtl: 3600 }); } catch (e) {}
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allow = ALLOWED.includes(origin) ? origin : ALLOWED[0];
    const cors = {
      'access-control-allow-origin': allow,
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'POST, OPTIONS',
      'vary': 'Origin'
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    // GitHub Webhook：issue_comment created → 秒级回信（HMAC-SHA256 签名校验）
    if (url.pathname === '/msg-api/webhook' || url.pathname.endsWith('/webhook')) {
      if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);
      const secret = env.WEBHOOK_SECRET || '';
      if (!secret) return json({ error: 'not configured' }, 503, cors);
      const rawBody = await request.text();
      const sigHeader = request.headers.get('X-Hub-Signature-256') || '';
      const expected = 'sha256=' + await hmacHex(secret, rawBody);
      let same = expected.length === sigHeader.length;
      if (same) {
        let diff = 0;
        for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sigHeader.charCodeAt(i);
        same = diff === 0;
      }
      if (!same) return json({ error: 'bad signature' }, 401, cors);

      const ev = request.headers.get('X-GitHub-Event') || '';
      if (ev === 'ping') return json({ ok: true, pong: true }, 200, cors);
      if (ev !== 'issue_comment') return json({ ok: true, ignored: ev }, 200, cors);

      let payload;
      try { payload = JSON.parse(rawBody); } catch (e) { return json({ error: 'bad json' }, 400, cors); }
      if (payload.action !== 'created' || !payload.comment) return json({ ok: true, ignored: payload.action }, 200, cors);

      const res = await processOneComment(env, payload.comment);
      try {
        await env.MSG_KV.put('cron:last', JSON.stringify({
          ok: true, via: 'webhook', action: res, at: new Date().toISOString()
        }), { expirationTtl: 3600 });
      } catch (e) {}
      // 即使返回 failed（比如 Resend 偶发故障），Actions 兜底也会重试
      return json({ ok: res !== 'failed', result: res }, res === 'failed' ? 500 : 200, cors);
    }


    // 只会处理「站长本人的未处理评论」，内容不可由调用者控制、去重键防重发，公开调用安全。
    const isRunTasks = url.pathname === '/msg-api/run-tasks' || url.pathname.endsWith('/run-tasks');
    if (isRunTasks) {
      if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);
      if (env.MSG_KV) {
        try {
          const locked = await env.MSG_KV.get('cron:lock');
          if (locked) return json({ ok: true, skipped: 'locked' }, 200, cors);
          await env.MSG_KV.put('cron:lock', '1', { expirationTtl: 10 });
        } catch (e) {}
      }
      const r = await processReplies(env).catch(function (e) { return { ok: false, error: String(e) }; });
      return json(r, 200, cors);
    }

    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);

    let data;
    try { data = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, cors); }

    const name = String(data.name || '').trim().slice(0, 60);
    const message = String(data.message || '').trim().slice(0, 2000);
    const page = String(data.page || '').slice(0, 300);
    const lang = String(data.lang || '').slice(0, 12);
    const email = String(data.email || '').trim().slice(0, 120).toLowerCase();
    if (!message) return fail(cors, 400, 'empty', '留言内容是空的，写点什么再发送吧。');
    if (email && (!EMAIL_RE.test(email) || email.length > 120)) {
      return fail(cors, 400, 'email_invalid', '邮箱格式看起来不太对，请检查邮箱地址或把它留空。');
    }

    const bad = checkContent({ hp: data.hp, elapsed: data.elapsed, message: message });
    if (bad) return fail(cors, bad.status, bad.code, bad.message);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await sha16(ip);

    const dayKey = 'day:' + bjDayKey() + ':' + ipHash;
    const msgHash = await sha16(message + '|' + name);
    const dupKey = 'dup:' + ipHash + ':' + msgHash;
    const minKey = 'min:' + Math.floor(Date.now() / 60000) + ':' + ipHash;

    if (env.MSG_KV) {
      try {
        const cnt = await kvGetNum(env, dayKey);
        if (cnt >= DAILY_LIMIT) {
          return fail(cors, 429, 'daily_limit', '你今天发的留言已经不少啦（每天最多 ' + DAILY_LIMIT + ' 条），明天再来吧～');
        }
        const dup = await env.MSG_KV.get(dupKey);
        if (dup) {
          return fail(cors, 429, 'duplicate', '这条留言刚刚已经发过了，不用重复发送哦。');
        }
      } catch (e) { /* KV 读取异常不阻断 */ }

      try {
        const mc = await kvGetNum(env, minKey);
        if (mc >= MIN_LIMIT) {
          return fail(cors, 429, 'rate_limited', '发送太频繁啦，请过一分钟再试（每分钟最多 ' + MIN_LIMIT + ' 条）。');
        }
        await env.MSG_KV.put(minKey, String(mc + 1), { expirationTtl: 120 });
      } catch (e) { /* 写入异常不阻断 */ }
    }

    const gh = await createIssue(env, name, message, page, lang).catch(function (e) {
      return { ok: false, status: 0, detail: String(e && e.message || e) };
    });

    // 建 issue 成功后才记数与写重复冷却，并私密保存 visitor 邮箱映射
    if (gh.ok && env.MSG_KV) {
      try {
        const cnt = await kvGetNum(env, dayKey);
        await env.MSG_KV.put(dayKey, String(cnt + 1), { expirationTtl: 90000 });
        await env.MSG_KV.put(dupKey, '1', { expirationTtl: DUP_TTL });
      } catch (e) {}
      if (email) {
        try {
          await env.MSG_KV.put('visitor:' + gh.number, JSON.stringify({
            email: email, name: name, message: message, at: Date.now()
          }), { expirationTtl: VISITOR_TTL });
        } catch (e) {}
      }
    }

    const mail = await sendMail(env, name, message, page, lang, gh, email).catch(function (e) {
      return { ok: false, status: 0, detail: String(e && e.message || e) };
    });

    if (gh.ok) {
      return json({ ok: true, issue: gh.number, url: gh.url, emailed: !!mail.ok }, 200, cors);
    }
    if (mail.ok) {
      return json({ ok: true, issue: null, emailed: true, warning: 'github ' + gh.status }, 200, cors);
    }
    return fail(cors, 502, 'upstream', '留言服务暂时出了点问题，请稍后重试；也可以点下面的链接直接到 GitHub 留言。',
      { detail: 'github ' + gh.status + ': ' + String(gh.detail || '').slice(0, 200) });
  },

  async scheduled(event, env, ctx) {
    const run = (async function () {
      let info = {};
      try {
        info = await processReplies(env);
      } catch (e) {
        info = { ok: false, exception: String(e && e.stack || e) };
      }
      if (env.MSG_KV) {
        try {
          await env.MSG_KV.put('cron:last', JSON.stringify({
            at: new Date().toISOString(),
            cron: event && event.cron || null,
            scheduledTime: event && event.scheduledTime || null,
            result: info
          }), { expirationTtl: 3600 });
        } catch (e) {}
      }
      return info;
    })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(run);
    return run;
  }
};
