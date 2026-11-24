/**
 * 惠省 (huisheng8.com) 每日自动签到
 *
 * - Cron Trigger 每天自动执行一次
 * - 逐个账号 POST https://huisheng8.com/wx/signIn（Authorization 头 = 抓包拿到的 token/cookie）
 * - 汇总结果后推送到 Webhook（markdown 字段）
 *
 * 环境变量：
 *   ACCOUNTS       必填(secret)  JSON 数组，例：[{"name":"138","token":"xxx"}]
 *   WEBHOOK_URL    必填(vars)    Webhook 地址
 *   WEBHOOK_SECRET 选填(secret)  Webhook 鉴权，作为 Authorization: Bearer <secret>
 *   TRIGGER_TOKEN  选填(secret)  手动触发 /run 的口令
 */

export interface Env {
  ACCOUNTS?: string;
  WEBHOOK_URL?: string;
  WEBHOOK_SECRET?: string;
  TRIGGER_TOKEN?: string;
}

interface Account {
  name: string;
  token: string;
}

interface SignInResult {
  name: string;
  ok: boolean;
  code: number | string | null;
  message: string;
  reward: string | null;
  streak: string | null;
  raw: string;
  error?: string;
}

interface RunSummary {
  ok: boolean;
  startedAt: string;
  durationMs: number;
  total: number;
  success: number;
  results: SignInResult[];
  webhook: { ok: boolean; status?: number; error?: string };
}

const SIGN_IN_URL = "https://huisheng8.com/wx/signIn";
const REQUEST_TIMEOUT_MS = 20_000;
const SIGN_IN_ATTEMPTS = 2;
const WEBHOOK_ATTEMPTS = 3;

const USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003128) NetType/WIFI Language/zh_CN";

const REWARD_KEYS = [
  "integral", "integrals", "points", "point", "score", "reward",
  "addIntegral", "addPoints", "amount", "value", "num", "todayIntegral",
];
const STREAK_KEYS = [
  "continuousDays", "continuousSign", "continuous", "continuity",
  "signDays", "signDay", "days", "day", "keepDays",
];

export default {
  /** Cron 触发 */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(run(env, "cron"));
  },

  /** 手动触发 / 健康检查 */
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ ok: true, service: "hs-wm-sign-in" });
    }

    if (url.pathname === "/run") {
      const token =
        (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim() ||
        (url.searchParams.get("token") ?? "").trim();

      if (!env.TRIGGER_TOKEN || token !== env.TRIGGER_TOKEN) {
        return json({ ok: false, error: "unauthorized" }, 401);
      }

      return json(await run(env, "manual"));
    }

    return new Response("Not Found", { status: 404 });
  },
};

async function run(env: Env, source: "cron" | "manual"): Promise<RunSummary> {
  const startedAt = new Date();
  const results: SignInResult[] = [];

  let accounts: Account[] = [];
  let configError = "";

  try {
    accounts = parseAccounts(env.ACCOUNTS);
    if (accounts.length === 0) configError = "ACCOUNTS 未配置或为空";
  } catch (err) {
    configError = `ACCOUNTS 解析失败：${errorMessage(err)}`;
  }

  if (configError) {
    results.push({
      name: "配置",
      ok: false,
      code: null,
      message: configError,
      reward: null,
      streak: null,
      raw: "",
    });
  } else {
    // 串行执行，避免并发触发风控
    for (const account of accounts) {
      const result = await signIn(account);
      results.push(result);
      console.log(
        `[signIn] ${result.name} -> ${result.ok ? "OK" : "FAIL"} ` +
          `code=${String(result.code)} msg=${result.message}`,
      );
    }
  }

  const success = results.filter((r) => r.ok).length;
  const markdown = buildMarkdown(results, startedAt);
  const webhook = await sendWebhook(env, markdown);

  console.log(`[run] source=${source} success=${success}/${results.length} webhook=${webhook.ok}`);

  return {
    ok: success === results.length && results.length > 0 && webhook.ok,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    total: results.length,
    success,
    results,
    webhook,
  };
}

/** 兼容多种写法：[{name,token}] / [{name,cookie}] / {"name":"token"} / ["token"] */
function parseAccounts(raw?: string): Account[] {
  if (!raw || raw.trim() === "") return [];

  const data: unknown = JSON.parse(raw);
  const list: Account[] = [];

  const toAccount = (name: string, token: unknown): Account | null => {
    if (typeof token !== "string" || token.trim() === "") return null;
    return { name: name.trim() || "未命名", token: token.trim() };
  };

  if (Array.isArray(data)) {
    data.forEach((item, index) => {
      if (typeof item === "string") {
        const account = toAccount(`账号${index + 1}`, item);
        if (account) list.push(account);
        return;
      }
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const token = obj.token ?? obj.cookie ?? obj.authorization ?? obj.auth;
        const account = toAccount(String(obj.name ?? obj.remark ?? `账号${index + 1}`), token);
        if (account) list.push(account);
      }
    });
  } else if (data && typeof data === "object") {
    for (const [name, token] of Object.entries(data as Record<string, unknown>)) {
      const account = toAccount(name, token);
      if (account) list.push(account);
    }
  }

  return list;
}

async function signIn(account: Account): Promise<SignInResult> {
  const result: SignInResult = {
    name: account.name,
    ok: false,
    code: null,
    message: "",
    reward: null,
    streak: null,
    raw: "",
  };

  let lastError = "";

  for (let attempt = 1; attempt <= SIGN_IN_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(SIGN_IN_URL, {
        method: "POST",
        headers: {
          Authorization: account.token,
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          "User-Agent": USER_AGENT,
          Referer: "https://servicewechat.com/",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const text = await res.text();
      result.raw = text;
      applyPayload(result, text, res.status);
      return result;
    } catch (err) {
      lastError = errorMessage(err);
      if (attempt < SIGN_IN_ATTEMPTS) await sleep(1000 * attempt);
    }
  }

  result.error = lastError;
  result.message = `请求失败：${lastError}`;
  return result;
}

function applyPayload(result: SignInResult, text: string, httpStatus: number): void {
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    /* 非 JSON，按纯文本处理 */
  }

  if (!payload || typeof payload !== "object") {
    result.message = text.trim().slice(0, 200) || `HTTP ${httpStatus}`;
    result.ok = httpStatus >= 200 && httpStatus < 300 && !/失败|异常|错误|过期|失效/.test(result.message);
    return;
  }

  const body = payload as Record<string, unknown>;
  result.code = (body.code ?? body.status ?? null) as number | string | null;
  result.message = String(body.msg ?? body.message ?? body.error ?? "").trim();

  const data =
    body.data && typeof body.data === "object"
      ? (body.data as Record<string, unknown>)
      : body;

  result.reward = pick(data, REWARD_KEYS);
  result.streak = pick(data, STREAK_KEYS);

  const codeOk = [0, 200, "0", "200"].includes(result.code as never);
  const failedWord = /失败|异常|错误|过期|失效|未登录|请登录/.test(result.message);
  result.ok = httpStatus < 400 && !failedWord && (codeOk || /成功/.test(result.message));

  if (!result.message) result.message = result.ok ? "签到成功" : `签到失败（code=${String(result.code)}）`;
}

function pick(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function buildMarkdown(results: SignInResult[], startedAt: Date): string {
  const success = results.filter((r) => r.ok).length;
  const lines: string[] = [];

  lines.push("## 惠省每日签到");
  lines.push(`> ${formatBeijingTime(startedAt)} · 成功 ${success}/${results.length}`);

  for (const result of results) {
    lines.push("");
    if (result.ok) {
      lines.push(`✅ **${result.name}** ${result.message || "签到成功"}`);
      const details: string[] = [];
      if (result.reward) details.push(`获得 **${result.reward}** 积分`);
      if (result.streak) details.push(`连续签到 **${result.streak}** 天`);
      if (details.length > 0) lines.push(`　${details.join(" · ")}`);
    } else {
      lines.push(`❌ **${result.name}** ${result.message || "签到失败"}`);
      if (result.error && !result.message.includes(result.error)) {
        lines.push(`　${result.error}`);
      }
    }
  }

  return lines.join("\n");
}

async function sendWebhook(
  env: Env,
  markdown: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const url = (env.WEBHOOK_URL ?? "").trim();

  if (!url || url.includes("<")) {
    return { ok: false, error: "WEBHOOK_URL 未配置（请替换 wrangler.jsonc 中的 <你的子域>）" };
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (env.WEBHOOK_SECRET) headers.Authorization = `Bearer ${env.WEBHOOK_SECRET}`;

  let lastError = "";

  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ markdown }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.ok) return { ok: true, status: res.status };

      const body = (await res.text().catch(() => "")).slice(0, 200);
      lastError = `HTTP ${res.status}${body ? ` ${body}` : ""}`;

      // 4xx 无需重试
      if (res.status >= 400 && res.status < 500) return { ok: false, status: res.status, error: lastError };
    } catch (err) {
      lastError = errorMessage(err);
    }

    if (attempt < WEBHOOK_ATTEMPTS) await sleep(1000 * attempt);
  }

  return { ok: false, error: lastError };
}

function formatBeijingTime(date: Date): string {
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);

  return formatted.replace(/\//g, "-");
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
