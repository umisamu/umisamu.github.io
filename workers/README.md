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
