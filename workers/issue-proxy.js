/**
 * umisamu.me「站内留言 → GitHub Issue + 邮件通知（可选）」代理（Cloudflare Worker）
 * 含无感防刷（v2，2027-01-01）：
 *   1) IP 每分钟限流（Workers Rate Limiting binding，MSG_RL：每 IP 60 秒最多 4 次）
 *   2) IP 每日限额（KV，MSG_KV：每 IP 每天最多 20 条成功留言）
 *   3) 重复内容冷却（KV：同一 IP 5 分钟内完全相同的留言直接拒绝）
 *   4) 蜜罐字段 hp：真人看不到不会填；脚本填了即拒（缺失字段兼容旧页面，不误伤）
 *   5) 表单停留时长 elapsed：若前端带了且 < 1500ms 就提交，判定过快（缺失字段兼容旧页面）
 *   6) 内容规则：链接超过 3 个 / 命中广告关键词 → 拒绝
 *   只有真正建 issue 成功后才写入 KV 计数与重复冷却，所以前端自动重试不会误伤、不占配额。
 *
 * Secrets / Bindings：
 *   - secret GITHUB_TOKEN    （必填）建 issue 用
 *   - secret RESEND_API_KEY  （可选）配了才发邮件
 *   - secret NOTIFY_EMAIL    （可选）收件邮箱，默认 umisamu@outlook.com
 *   - var    MAIL_FROM       （可选）发件地址，默认 onboarding@resend.dev
 *   - binding MSG_RL         （ratelimit）每分钟限流
 *   - binding MSG_KV         （kv_namespace）日限额与去重
 *
 * 返回：业务拒绝统一 { error: <机器码>, message: <中文友好提示> } + 对应 HTTP 状态码，
 *      前端 v1.13.4+ 直接展示 message；旧版前端会显示「(HTTP 状态码)」也不影响功能。
 */

const ALLOWED = ['https://umisamu.me', 'https://www.umisamu.me', 'https://umisamu.github.io'];
const REPO = 'umisamu/umisamu.github.io';
const DEFAULT_TO = 'umisamu@outlook.com';
const DEFAULT_FROM = 'onboarding@resend.dev';

const DAILY_LIMIT = 20;          // 每 IP 每天最多 20 条
const MIN_LIMIT = 3;             // 每 IP 每分钟最多 3 条（KV 计数，精确生效）
const DUP_TTL = 300;             // 重复内容冷却 5 分钟
const MIN_ELAPSED_MS = 1500;     // 打开弹窗到提交最少间隔
const MAX_LINKS = 3;             // 最多 3 个链接

const SPAM_RE_LATIN = /\b(viagra|cialis|casino|betting|porn|sex|xxx|crypto\s+invest|forex)\b/i;
const SPAM_WORDS_CN = ['博彩', '赌场', '赌博', '棋牌游戏', '代孕', '开发票', '代开发票', '刷单兼职', '日赚千元', '保本理财', '稳赚不赔', '配资平台'];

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
  // 北京时间日期，用于「每天」限额分桶
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function bjTime() {
  try { return new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' (北京时间)'; }
  catch (e) { return new Date().toISOString(); }
}

// 本地内容规则检查：通过返回 null，拒绝返回 {status, code, message}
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
    if (!message) return fail(cors, 400, 'empty', '留言内容是空的，写点什么再发送吧。');

    // 1) 内容与表单行为规则
    const bad = checkContent({ hp: data.hp, elapsed: data.elapsed, message: message });
    if (bad) return fail(cors, bad.status, bad.code, bad.message);

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const ipHash = await sha16(ip);

    // 3) KV：每日限额 + 重复内容冷却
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

      // 每分钟限额：KV 计数（真正的精确拦截层）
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

    // 4) 建 issue 成功后才记数与写重复冷却（重试不误伤）
    if (gh.ok && env.MSG_KV) {
      try {
        const cnt = await kvGetNum(env, dayKey);
        await env.MSG_KV.put(dayKey, String(cnt + 1), { expirationTtl: 90000 });
        await env.MSG_KV.put(dupKey, '1', { expirationTtl: DUP_TTL });
      } catch (e) { /* 计数失败不影响结果 */ }
    }

    const mail = await sendMail(env, name, message, page, lang, gh).catch(function (e) {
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
  }
};
