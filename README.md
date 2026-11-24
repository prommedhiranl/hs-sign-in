# 惠省自动签到 · Cloudflare Workers

把手动签到（`POST https://huisheng8.com/wx/signIn`）变成每天自动执行、并把结果推送到 Webhook 的 Cloudflare Worker。

- 定时：Cloudflare Cron Trigger（默认北京时间每天 **00:05**）
- 多账号：一次请求串行签到，避免风控
- 通知：签到结果汇总成一条 markdown 推送到你的 Webhook
- 手动：`POST /run` 可随时触发测试

## 1. 目录结构

```
.
├── src/index.ts          # Worker 全部逻辑
├── wrangler.jsonc        # Worker 配置 + Cron 表达式
├── .dev.vars.example     # 本地调试变量模板
├── package.json
└── tsconfig.json
```

> 本地的 `.http` 抓包文件已被 `.gitignore` 忽略，不会提交到仓库。

## 2. 安装依赖

```bash
npm install
```

## 3. 配置

### 3.1 Webhook 地址

编辑 `wrangler.jsonc`，把 `<你的子域>` 换成你自己的：

```jsonc
"vars": {
  "WEBHOOK_URL": "https://qbot-webhook.abc123.workers.dev/webhook"
}
```

### 3.2 账号列表（ACCOUNTS）

`ACCOUNTS` 是一个 JSON 数组，`token` 就是 `.http` 文件里 `Authorization:` 后面的值，**原样粘贴，不要加 `Bearer`**：

```json
[
  { "name": "138", "token": "xxxxxxxx" },
  { "name": "177", "token": "xxxxxxxx" },
  { "name": "yjj", "token": "xxxxxxxx" },
  { "name": "186", "token": "xxxxxxxx" }
]
```

也支持这两种简写：

```json
{ "138": "token-a", "177": "token-b" }
```

```json
["token-a", "token-b"]
```

### 3.3 设置 secrets

```bash
npx wrangler secret put ACCOUNTS
# 粘贴上面那行 JSON，回车

npx wrangler secret put WEBHOOK_SECRET
# 粘贴你的 webhook 密钥

npx wrangler secret put TRIGGER_TOKEN
# 自己随便定一个，用于手动触发
```

## 4. 部署

```bash
npm run deploy
```

部署成功后会自动注册 `wrangler.jsonc` 里的 Cron。

## 5. 测试

### 5.1 本地

```bash
cp .dev.vars.example .dev.vars   # Windows: copy .dev.vars.example .dev.vars
# 编辑 .dev.vars 填好真实值
npm run dev
```

然后另开一个终端：

```bash
curl -X POST http://localhost:8787/run -H "Authorization: Bearer <TRIGGER_TOKEN>"
```

### 5.2 线上手动触发

```bash
curl -X POST https://hs-wm-sign-in.<你的子域>.workers.dev/run \
  -H "Authorization: Bearer <TRIGGER_TOKEN>"
```

返回示例：

```json
{
  "ok": false,
  "startedAt": "2026-11-28T16:05:00.000Z",
  "durationMs": 2314,
  "total": 4,
  "success": 3,
  "results": [
    { "name": "138", "ok": true, "code": 200, "message": "签到成功", "reward": "50", "streak": "7" }
  ],
  "webhook": { "ok": true, "status": 200 }
}
```

### 5.3 查看日志

```bash
npm run tail
```

## 6. 推送效果

推送体固定为：

```json
{ "markdown": "..." }
```

渲染出来大致是：

```markdown
## 惠省每日签到
> 2026-11-28 00:05:03 · 成功 3/4

✅ **138** 签到成功
　获得 **50** 积分 · 连续签到 **7** 天

❌ **177** 签到失败
　签到失败：获取用户信息异常
```

## 7. 修改执行时间

Cron 是 **UTC**，北京时间 = UTC+8。

| 北京时间 | Cron 表达式 |
| --- | --- |
| 00:05 | `5 16 * * *`（默认） |
| 08:00 | `0 0 * * *` |
| 09:30 | `30 1 * * *` |

改 `wrangler.jsonc` 的 `triggers.crons` 后重新 `npm run deploy`。

如果想「早上失败晚上再补一次」，可以写两条：

```jsonc
"crons": ["5 16 * * *", "5 0 * * *"]
```

（重复签到接口一般会返回「今日已签到」，不会出问题。）

## 8. 注意事项

- `token` 会过期，失效后对应账号会推送 ❌，重新抓包更新 `ACCOUNTS` 即可：
  `npx wrangler secret put ACCOUNTS`
- `ACCOUNTS` 含账号凭证，**只能放 secret**，不要写进 `wrangler.jsonc` 的 `vars`。
- 免费版 Workers 每天 10 万次请求，这个用量完全够。
- Cron 触发的最小粒度是 1 分钟，且可能延迟几分钟执行，属于正常现象。
