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
