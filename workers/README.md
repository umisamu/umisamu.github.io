# workers — 站内留言 → GitHub 议题 代理

站点留言功能默认行为（`MSG_ENDPOINT` 为空）：

1. 访客填好表单点「发送」
2. 打开预填好的 GitHub「新建议题」页面（标题 = `[站内留言] 称呼`，正文 = 留言 + 联系方式 + 来源页面）
3. 访客在 GitHub 上点 **Submit new issue** 完成（**需要登录 GitHub**）

如果希望访客**不用 GitHub 账号、点一下就直接变成 issue**，用 Cloudflare Worker 做一层代理：

## 部署 Cloudflare Worker（免费）

1. 打开 https://dash.cloudflare.com → Workers & Pages → Create → Create Worker
2. 名字随意（如 `umisamu-msg`），把 `issue-proxy.js` 的内容粘进去 → Deploy
3. 进入该 Worker → Settings → Variables and Secrets → Add
   - 类型：**Secret**
   - 变量名：`GITHUB_TOKEN`
   - 值：GitHub 账号 **umisamu** 的 Fine-grained token，只勾选本仓库的 **Issues: Read and write**（不需要 Contents）
4. Deploy 后得到一个 `https://xxx.workers.dev` 地址
5. 本地执行（把 12 页的 `MSG_ENDPOINT` 填上这个地址）：
   ```bash
   python3 tools/set_msg_endpoint.py --url 'https://xxx.workers.dev'
   ```
   然后 `python3 tools/push.py "..." index.html en/index.html ja/index.html zh-hant/index.html staff/index.html en/staff/index.html ja/staff/index.html zh-hant/staff/index.html zerotime/index.html en/zerotime/index.html ja/zerotime/index.html zh-hant/zerotime/index.html data/ann.json`

> 说明：Worker 只允许 `https://umisamu.me` 的跨域请求；留言长度上限 2000 字；创建后的 issue 在仓库 Issues 里可见，标题 `[站内留言] 称呼`。

---

# admin-proxy.js — 管理后台服务端（v1.12.0 起）

管理后台 `/admin/` 的密码校验和 GitHub token 已挪到这个 Worker 里，公开页面不再含密码哈希、也不再直连 GitHub API。

## 部署

1. Cloudflare 控制台 → Workers & Pages → Create Worker（比如叫 `umisamu-admin`），粘贴 `admin-proxy.js` 内容 → Deploy
2. 该 Worker → Settings → Variables and Secrets → 加 Secret：
   - `ADMIN_PASSWORD` = 你的管理密码
   - `GITHUB_TOKEN` = umisamu 账号的 Fine-grained token（只选本仓库，权限 **Contents: Read and write**）
   - `SESSION_SECRET`（可选）= 随机长字符串，用于会话 token 签名（不填则用 ADMIN_PASSWORD 派生）
3. 部署后得到 `https://xxx.workers.dev`
4. 打开 https://umisamu.me/admin/ → 在「后台服务地址」填这个 URL + 密码 → 进入
   （也可以本地跑 `python3 tools/set_admin_api.py --url 'https://xxx.workers.dev'` 预填地址后 push admin/index.html）

接口：`POST /login`（{password} → {token, exp}，24h 会话）｜`GET /ann.json`｜`PUT /ann.json`（后两个带 `Authorization: Bearer <token>`）

## 留言防乱发（v1.13.4 起，2027-01-01）

无感防刷（不弹验证码，国内无额外第三方请求），全部在 `umisamu-msg` Worker 内完成：

| 规则 | 阈值 | 存储 |
| --- | --- | --- |
| 每分钟限额 | 每 IP 3 条/分钟 | KV（精确计数，先判后加） |
| 每日限额 | 每 IP 20 条/天（按北京时间分桶） | KV |
| 重复内容冷却 | 同一 IP 5 分钟内完全相同的留言（含称呼哈希）拒绝 | KV，TTL 300s |
| 蜜罐字段 | 请求带 `hp` 且非空 → 拒绝（真人看不到该隐藏输入框） | — |
| 过快提交 | 前端带 `elapsed` 且 < 1500ms → 拒绝（不带则放行，兼容旧页面） | — |
| 内容规则 | 链接 > 3 个 / 命中中英文广告关键词 → 拒绝 | — |

- **为什么不用 Workers 原生 Rate Limiting 做分钟限流**：实测它按机房内机器本地近似计数，连续 6 个请求被分摊后全部放行，防不了慢刷，故只用 KV。上传 Worker 时已去掉 `ratelimit` binding。
- KV namespace：`umisamu-msg-guard`，id `9382b07a8fd74541a0b6c6f5d11d4bc3`，绑定名 `MSG_KV`。
- 只有建 issue 成功才写「日计数」和「重复冷却」，所以前端自动重试、GitHub 故障重试都不会误占配额或触发重复拦截；「分钟计数」在尝试建 issue 前累加（防刷本身需要限制尝试次数）。
- 业务拒绝返回 `{error: 机器码, message: 中文提示}` + HTTP 400/429；前端 v1.13.4+ 直接显示 `message` 且 4xx 不自动重试。旧版前端显示 `(HTTP 429)` 也能正常理解。
- 想改阈值：改 `issue-proxy.js` 顶部常量 `DAILY_LIMIT` / `MIN_LIMIT` / `DUP_TTL` / `MIN_ELAPSED_MS` / `MAX_LINKS` 后重新上传。

## 私信回信（v1.14.0 起，2027-01-01）

- 前端表单新增可选「你的邮箱」（`email` 字段，不填也能留言）。**Worker 绝不把 email 写进公开 GitHub issue**，只存到 KV `visitor:<issue号>`（JSON：email/name/message/at，TTL 90 天）。
- 给站长的通知邮件（`sendMail`，发到 `NOTIFY_EMAIL = umisamu@outlook.com`）里会附上访客邮箱与回信指引；未留邮箱则提示无法私下回信。
- **Cron Trigger `* * * * *`**（每分钟一次，通过 `PUT /accounts/{acc}/workers/scripts/umisamu-msg/schedules`，body 为纯数组 `[{"cron":"* * * * *"}]` 设置）调用 `processReplies`：
  - 拉取 `issues/comments?since=now-5min&per_page=50&sort=created&direction=asc`；
  - 只处理 `user.login === 'umisamu'`（站长本人）的评论；
  - 开头为 `[内部]` / `不发：` / `/skip` 的评论视为内部备注不发送；
  - 查 KV `visitor:<issue号>`，有邮箱则用 Resend 发回信邮件（`to` 访客、`bcc` 站长、`reply_to` 站长邮箱、`from` 默认 `umisamu 站长 <reply@mail.umisamu.me>`）；
  - 成功或跳过写 `cm:<commentId>`（TTL 7 天）防重；发送失败不写，5 分钟窗口内下轮自动重试。
- **发信域名**：Resend 域名 `mail.umisamu.me`（已 verified，receiving disabled；纯发信子域，不影响根域邮箱）。发信记录为 Cloudflare DNS 中的 `resend._domainkey.mail` TXT、`send.mail` MX+TXT、`rsend.mail` CNAME（灰云仅 DNS）。Resend 规则：测试发件域 `onboarding@resend.dev` 只能发给注册邮箱；**给访客发信必须用已 verified 的域名发件地址**。

### Webhook 秒级主通道（2027-01-01 补充）

- Cloudflare Cron 在本账号上未稳定触发（后台查不到对应运行），因此主通道改为 **GitHub Webhook（`issue_comment` 事件）**：
  - Hook URL：`https://umisamu.me/msg-api/webhook`（复用 `umisamu.me/msg-api*` 路由），config 里 `content_type=json`、`secret` 存于 GitHub webhook config 与 Worker secret `WEBHOOK_SECRET`（两边一致）。
  - Worker 收到后校验 `X-Hub-Signature-256`（HMAC-SHA256，常量时间比对），处理 `action === 'created'` 的评论，**1~10 秒内**发出回信邮件（实测评论后 9.9s Resend 状态 `delivered`）。
- 三层触发共用 `cm:<commentId>` 去重键，绝不重发：
  1. GitHub Webhook（主，秒级）
  2. GitHub Actions `.github/workflows/reply-mailer.yml`（`issue_comment` created + 每 5 分钟 schedule + 手动 dispatch，POST `https://umisamu.me/msg-api/run-tasks`）
  3. Cloudflare Cron `* * * * *`（兜底）
- `/msg-api/run-tasks` 为幂等触发端点：带 10 秒 KV 锁 `cron:lock`，只处理站长（`OWNER_LOGIN = 'umisamu'`）本人的未处理评论，调用者无法注入内容或指定收件人。
- 监控：每次执行写 KV `cron:last`（TTL 1h），记录最近一次执行来源与结果。
- 改 `OWNER_LOGIN`：只有该 GitHub 账号发的评论会被当成站长回信转发给访客。

### 回信通知策略调整（2027-01-01 晚）

- 回信邮件**不再 bcc 抄送站长**（平时站长邮箱不会收到回信副本；要查记录直接看对应 issue 评论即可）。
- 访客回信邮件的 `reply_to` 仍为站长邮箱（访客点「回复」即回到 `umisamu@outlook.com`）。
- **发送失败**时给站长发一封告警邮件（标题 `[umisamu] 回信发送失败，请手动处理`，含访客邮箱、原留言、你写的回复、失败原因与 issue 链接）；同一条评论最多告警一封（KV 键 `failalert:<commentId>`，TTL 1 天），系统仍会自动重试。
