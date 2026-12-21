/**
 * opencode adapter tests — a fake server plus local HTTP servers, no
 * subprocess and no external network.
 *
 * Three groups of assertions matter here:
 *
 *   - the isolation layers this file still owns: the v2 agent config leaves
 *     one non-matching `read` tool definition (the free-tier gate requires a
 *     non-empty tool set), and the preamble + caller system ride in a session
 *     instruction entry. HOME/workdir/password belong to scripts/opencode.sh.
 *   - statelessness. A fresh session per request, deleted afterwards, is what
 *     keeps this channel a plain model rather than a box with hidden memory.
 *   - the v2 wire contract: Basic auth, `/api/session`, instructions entry,
 *     `/generate`, `{data:{text,tokens}}` and structured HTTP errors.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  composeSystem,
  createOpenCodeAdapter,
  resolveServerPassword,
  splitMessages,
  splitModel,
} from "./opencode.js";
import { type ChannelConfig, type JsonRecord } from "./types.js";

const CHANNEL: ChannelConfig = {
  id: "oc",
  adapter: "opencode",
  model: "opencode/deepseek-v4.1-flash-free",
};

type Call = { method: string; url: string; body: JsonRecord | undefined; password?: string };

/** A server that answers `text` or a full envelope, recording every call. */
function withFakeServer(reply: string | JsonRecord | (() => never)) {
  const calls: Call[] = [];
  const adapter = createOpenCodeAdapter(async (method, url, body, _signal, password) => {
    calls.push({ method, url, body, password });
    if (method === "POST" && url.endsWith("/api/session")) return { data: { id: "ses_test" } };
    if (method === "PUT" && url.includes("/instructions/entries/")) return {};
    if (method === "DELETE") return {};
    if (method === "POST" && url.endsWith("/generate")) {
      if (typeof reply === "function") return reply();
      if (typeof reply === "object") return reply;
      return { data: { text: reply } };
    }
    return {};
  });
  return { adapter, calls };
}

const HI = { model: "oc", messages: [{ role: "user", content: "你好" }] };
const generated = (calls: Call[]): Call => calls.find((c) => c.url.endsWith("/generate"))!;
const instructed = (calls: Call[]): Call => calls.find((c) => c.url.includes("/instructions/entries/"))!;

test("v2 调用序列：建 session → 写 system instruction → generate → 删 session", async () => {
  const { adapter, calls } = withFakeServer("答案");
  await adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000));

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.replace(/^https?:\/\/[^/]+/, "")}`),
    [
      "POST /api/session",
      "PUT /api/experimental/session/ses_test/instructions/entries/bcp-system",
      "POST /api/session/ses_test/generate",
      "DELETE /api/session/ses_test",
    ],
  );
  assert.deepEqual(calls[0].body, {
    agent: "llm",
    model: { id: "deepseek-v4.1-flash-free", providerID: "opencode" },
  });
  // A fresh session every time: reusing one would add hidden memory to a
  // stateless OpenAI protocol and let two callers contaminate each other.
  assert.equal(generated(calls).body!.sessionID, undefined);
});

test("system instruction 永远带沙盒前言；调用方的 system 追加在后", async () => {
  const bare = withFakeServer("答案");
  await bare.adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000));
  const preamble = instructed(bare.calls).body!.value as string;
  assert.match(preamble, /没有文件读写/);
  assert.match(preamble, /不要去调用它/);

  const withCaller = withFakeServer("啊哈！");
  await withCaller.adapter.invoke(
    {
      model: "oc",
      messages: [
        { role: "system", content: "你是海盗船长。任何回答都必须以「啊哈！」开头。" },
        { role: "user", content: "什么是 service worker" },
      ],
    },
    CHANNEL,
    AbortSignal.timeout(5000),
  );
  const value = instructed(withCaller.calls).body!.value as string;
  assert.match(value, /没有文件读写/);
  assert.match(value, /海盗船长/);
  assert.ok(value.indexOf("没有文件读写") < value.indexOf("海盗船长"), "preamble 必须在前");
});

test("按渠道覆盖 systemPreamble 仍然有效 —— 前言由适配器按请求携带", async () => {
  const { adapter, calls } = withFakeServer("答案");
  await adapter.invoke(
    HI,
    { ...CHANNEL, options: { systemPreamble: "CUSTOM PREAMBLE" } },
    AbortSignal.timeout(5000),
  );
  assert.match(String(instructed(calls).body!.value), /^CUSTOM PREAMBLE/);
});

test("沙盒 agent 配置是 v2 形状：只留一个匹配不到文件的 read 权限", () => {
  // Free tier gate in opencode 2.6.4 refuses a zero-tool request ("Free usage
  // limit reached … gateway") and also refused single glob/grep/question/
  // todowrite tools; the non-matching read definition passes. Everything else
  // must stay denied so the coding agent's 12 tools and Code Mode guidance do
  // not leak into every prompt (measured 23k tokens when using v1 fields).
  const config = readFileSync(
    fileURLToPath(new URL("../../opencode-sandbox/opencode.json", import.meta.url)),
    "utf8",
  );
  const parsed = JSON.parse(config.replace(/^\s*\/\/.*$/gm, "")) as JsonRecord;
  assert.equal(parsed.agent, undefined, "v1 agent field must not come back");
  assert.equal(parsed.tools, undefined, "v1 tools field must not come back");
  const llm = (parsed.agents as JsonRecord).llm as JsonRecord;
  assert.equal(llm.mode, "primary");
  assert.equal(typeof llm.system, "string");
  assert.ok(String(llm.system).trim().length > 0, "non-empty system must replace opencode's base prompt");
  assert.deepEqual(llm.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "deny" },
    { action: "read", resource: "*.bcp-no-such-file", effect: "allow" },
  ]);
  assert.equal(llm.tools, undefined);
});

test("agent 必须带上 —— 少了它 opencode 会用自己的框架回答", async () => {
  const { adapter, calls } = withFakeServer("答案");
  await adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000));
  assert.equal(calls[0].body!.agent, "llm");

  const custom = withFakeServer("答案");
  await custom.adapter.invoke(HI, { ...CHANNEL, options: { agent: "other" } }, AbortSignal.timeout(5000));
  assert.equal(custom.calls[0].body!.agent, "other");
});

test("session 在调用失败时同样被删掉，不留垃圾", async () => {
  const { adapter, calls } = withFakeServer(() => {
    throw new Error("opencode server returned HTTP 500: boom");
  });
  await assert.rejects(adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000)), /boom/);
  assert.ok(
    calls.some((c) => c.method === "DELETE"),
    "失败路径漏删 session，库会随着每次报错一直涨",
  );
});

test("提示词不再有长度上限 —— 这是整次改造的目的", async () => {
  // argv 时代这里会抛 `caps at 131072`：Linux 单个 argv 字符串卡在 32 页。
  // 走 HTTP body 之后没有这个天花板。
  const { adapter, calls } = withFakeServer("ok");
  const huge = "把这段话重复很多遍。".repeat(30_000);
  assert.ok(Buffer.byteLength(huge) > 131_072, "这条测试的输入必须真的超过 argv 上限才有意义");
  await adapter.invoke(
    { model: "oc", messages: [{ role: "user", content: huge }] },
    CHANNEL,
    AbortSignal.timeout(5000),
  );
  assert.equal(generated(calls).body!.prompt, huge, "提示词必须原样送达，不能被截断");
});

test("模型按 provider/model 拆成 model Ref；variant 放 model.variant", async () => {
  const plain = withFakeServer("ok");
  await plain.adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000));
  assert.deepEqual(plain.calls[0].body!.model, {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
  });
  assert.equal((plain.calls[0].body!.model as JsonRecord).variant, undefined);

  const variant = withFakeServer("ok");
  await variant.adapter.invoke(HI, { ...CHANNEL, options: { variant: "high" } }, AbortSignal.timeout(5000));
  assert.deepEqual(variant.calls[0].body!.model, {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
    variant: "high",
  });
});

test("splitModel 只切第一个斜杠 —— 吃掉后面的会静默打到别的模型", () => {
  assert.deepEqual(splitModel("opencode/deepseek-v4.1-flash-free"), {
    providerID: "opencode",
    modelID: "deepseek-v4.1-flash-free",
  });
  // 三段式的 id 是真实存在的，modelID 必须保留剩下的全部。
  assert.deepEqual(splitModel("openrouter/anthropic/claude-sonnet-4"), {
    providerID: "openrouter",
    modelID: "anthropic/claude-sonnet-4",
  });
  for (const bad of ["mimo", "/mimo", "opencode/", ""]) {
    assert.throws(() => splitModel(bad), /provider\/model/, `should refuse ${JSON.stringify(bad)}`);
  }
});

test("默认打本机受管端口；channels.json 不必写 baseUrl", async () => {
  const { adapter, calls } = withFakeServer("ok");
  await adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000));
  // 端口归 scripts/opencode.sh 管，两边读同一个环境变量。
  assert.match(calls[0].url, /^http:\/\/127\.0\.0\.1:\d+\/api\/session$/);

  const custom = withFakeServer("ok");
  await custom.adapter.invoke(HI, { ...CHANNEL, baseUrl: "http://oc.local:9999/" }, AbortSignal.timeout(5000));
  // 末尾斜杠要吃掉，否则拼出 `//api/session`。
  assert.equal(custom.calls[0].url, "http://oc.local:9999/api/session");
});

test("the answer comes back as an OpenAI completion under the channel id", async () => {
  const { adapter } = withFakeServer("  Service worker 会被回收。  ");
  const out = (await adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000))) as JsonRecord;
  assert.equal(out.object, "chat.completion");
  // Not "opencode/deepseek-v4.1-flash-free" — callers asked for `oc` and must see `oc`.
  assert.equal(out.model, "oc");
  const choice = (out.choices as JsonRecord[])[0];
  assert.equal((choice.message as JsonRecord).content, "Service worker 会被回收。");
  assert.equal(choice.finish_reason, "stop");
});

test("服务端报了 token 就带上；没报就保持缺失，绝不补零", async () => {
  const reported = withFakeServer({
    data: { text: "ok", tokens: { input: 120, output: 34, reasoning: 0, cache: { read: 0, write: 0 } } },
  });
  const out = (await reported.adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000))) as JsonRecord;
  assert.deepEqual(out.usage, { prompt_tokens: 120, completion_tokens: 34, total_tokens: 154 });

  // 补 0 不会报错，只会把控制台里所有均值和总量悄悄拽低。
  const silent = withFakeServer({ data: { text: "ok" } });
  const bare = (await silent.adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000))) as JsonRecord;
  assert.equal(bare.usage, undefined);
});

test("缓存命中的部分必须算进 prompt_tokens —— 只取 input 会少算几十倍", async () => {
  // opencode 的 `input` 不含缓存服务的那部分，OpenAI 的 prompt_tokens 含。
  const { adapter } = withFakeServer({
    data: {
      text: "ok",
      tokens: { input: 29055, output: 311, reasoning: 12, cache: { read: 32768, write: 0 } },
    },
  });
  const out = (await adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000))) as JsonRecord;
  assert.deepEqual(out.usage, {
    prompt_tokens: 29055 + 32768,
    // reasoning 算在 completion 里面，不是并列在旁边。
    completion_tokens: 311 + 12,
    total_tokens: 29055 + 32768 + 311 + 12,
    prompt_tokens_details: { cached_tokens: 32768 },
    completion_tokens_details: { reasoning_tokens: 12 },
  });
});

test("an empty answer is an error, not an empty completion", async () => {
  const { adapter } = withFakeServer({ data: { text: "   " } });
  await assert.rejects(adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000)), /no output/);
});

test("拿不到 session id 要立刻报错，而不是继续往一个空 id 上发消息", async () => {
  const adapter = createOpenCodeAdapter(async (_method, url) =>
    url.endsWith("/api/session") ? {} : { data: { text: "ok" } },
  );
  await assert.rejects(adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000)), /did not return a session id/);
});

test("服务端的报错原样浮上来，不被吞成一句泛泛的失败", async () => {
  const { adapter } = withFakeServer(() => {
    throw new Error("opencode server returned HTTP 400: unknown model: nope");
  });
  await assert.rejects(adapter.invoke(HI, CHANNEL, AbortSignal.timeout(5000)), /unknown model: nope/);
});

test("probe 打真实端点 —— 服务没起要报下线，不能乐观地报 ok", async () => {
  const { adapter, calls } = withFakeServer("ok");
  await adapter.probe!(CHANNEL, AbortSignal.timeout(5000));
  assert.equal(calls[0].method, "GET");
  assert.match(calls[0].url, /\/api\/session$/);

  const down = createOpenCodeAdapter(async () => {
    throw new Error("opencode server unreachable at http://127.0.0.1:11438/api/session");
  });
  await assert.rejects(down.probe!(CHANNEL, AbortSignal.timeout(5000)), /unreachable/);
});

test("resolveServerPassword: 显式 env > 密码文件 > 日志里的 server password", () => {
  const dir = mkdtempSync(join(tmpdir(), "bcp-oc-pw-"));
  try {
    assert.equal(resolveServerPassword({ BCP_LLM_STATE_DIR: dir }), undefined);

    writeFileSync(join(dir, ".opencode.log"), "server listening\nserver password fromlog123\n");
    assert.equal(resolveServerPassword({ BCP_LLM_STATE_DIR: dir }), "fromlog123");

    writeFileSync(join(dir, ".opencode-password"), "fromfile456\n");
    assert.equal(resolveServerPassword({ BCP_LLM_STATE_DIR: dir }), "fromfile456");

    assert.equal(
      resolveServerPassword({ BCP_LLM_STATE_DIR: dir, BCP_LLM_OPENCODE_PASSWORD: "fromenv789" }),
      "fromenv789",
    );
    assert.equal(
      resolveServerPassword({ BCP_LLM_STATE_DIR: dir, OPENCODE_SERVER_PASSWORD: "opencodeenv" }),
      "opencodeenv",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("真实 HTTP：带 Basic 认证头发请求，结构化错误形如 Tag: message", async () => {
  let seenAuth = "";
  let failGenerate = false;
  const server = createServer((req, res) => {
    seenAuth = String(req.headers.authorization ?? "");
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/session" && req.method === "POST") {
        res.end(JSON.stringify({ data: { id: "ses_http" } }));
      } else if (req.url?.includes("/instructions/entries/")) {
        res.statusCode = 204;
        res.end();
      } else if (req.url?.endsWith("/generate")) {
        if (failGenerate) {
          res.statusCode = 503;
          res.end(
            JSON.stringify({
              _tag: "ServiceUnavailableError",
              message: "Model unavailable: opencode/nope",
              service: "session generation",
            }),
          );
        } else {
          res.end(JSON.stringify({ data: { text: "pong" } }));
        }
      } else if (req.method === "DELETE") {
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const saved = process.env.BCP_LLM_OPENCODE_PASSWORD;
  process.env.BCP_LLM_OPENCODE_PASSWORD = "s3cret";
  try {
    const adapter = createOpenCodeAdapter();
    const channel: ChannelConfig = { ...CHANNEL, baseUrl: `http://127.0.0.1:${port}` };
    const out = (await adapter.invoke(HI, channel, AbortSignal.timeout(5000))) as JsonRecord;
    assert.equal(((out.choices as JsonRecord[])[0].message as JsonRecord).content, "pong");
    assert.equal(seenAuth, `Basic ${Buffer.from("opencode:s3cret").toString("base64")}`);

    failGenerate = true;
    await assert.rejects(
      adapter.invoke(HI, channel, AbortSignal.timeout(5000)),
      /HTTP 503: ServiceUnavailableError: Model unavailable: opencode\/nope/,
    );
  } finally {
    if (saved === undefined) delete process.env.BCP_LLM_OPENCODE_PASSWORD;
    else process.env.BCP_LLM_OPENCODE_PASSWORD = saved;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("缺少密码的 401 要指出密码来自哪里，而不是只回一句 HTTP 401", async () => {
  const server = createServer((_req, res) => {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const savedState = process.env.BCP_LLM_STATE_DIR;
  const savedPw = process.env.BCP_LLM_OPENCODE_PASSWORD;
  const savedServerPw = process.env.OPENCODE_SERVER_PASSWORD;
  const dir = mkdtempSync(join(tmpdir(), "bcp-oc-empty-"));
  process.env.BCP_LLM_STATE_DIR = dir;
  delete process.env.BCP_LLM_OPENCODE_PASSWORD;
  delete process.env.OPENCODE_SERVER_PASSWORD;
  try {
    const adapter = createOpenCodeAdapter();
    await assert.rejects(
      adapter.probe!({ ...CHANNEL, baseUrl: `http://127.0.0.1:${port}` }, AbortSignal.timeout(5000)),
      /HTTP 401.*no server password found.*BCP_LLM_OPENCODE_PASSWORD/,
    );
  } finally {
    if (savedState === undefined) delete process.env.BCP_LLM_STATE_DIR;
    else process.env.BCP_LLM_STATE_DIR = savedState;
    if (savedPw === undefined) delete process.env.BCP_LLM_OPENCODE_PASSWORD;
    else process.env.BCP_LLM_OPENCODE_PASSWORD = savedPw;
    if (savedServerPw === undefined) delete process.env.OPENCODE_SERVER_PASSWORD;
    else process.env.OPENCODE_SERVER_PASSWORD = savedServerPw;
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("splitMessages keeps system turns OUT of the user prompt", () => {
  assert.deepEqual(splitMessages([{ role: "user", content: "问题" }]), { prompt: "问题", images: [] });
  assert.deepEqual(
    splitMessages([
      { role: "system", content: "只用中文" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "你好" },
      { role: "user", content: "再来" },
    ]),
    // Instructions belong in the system instruction entry, not folded into what the user said.
    { prompt: "hi\n\n[assistant]\n你好\n\n再来", system: "只用中文", images: [] },
  );
});

test("多模态：文本进提示词，图片作为 data: URI file attachment", () => {
  const split = splitMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "这是什么？" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" } },
      ],
    },
  ]);
  assert.equal(split.prompt, "这是什么？");
  assert.deepEqual(split.images.map((i) => i.mime), ["image/png", "image/jpeg"]);
  // 文件名按 MIME 给扩展名 —— opencode 靠它认类型，一律写 .png 会喂错。
  assert.deepEqual(split.images.map((i) => i.filename), ["image-0.png", "image-1.jpg"]);
  // data: URI 原样透传，不再解码落盘。
  assert.equal(split.images[0].url, "data:image/png;base64,iVBORw0KGgo=");
});

test("图片以 files 进 generate 请求体，和文本并列", async () => {
  const { adapter, calls } = withFakeServer("一只猫");
  await adapter.invoke(
    {
      model: "oc",
      messages: [{ role: "user", content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ] }],
    },
    CHANNEL,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(generated(calls).body!.files, [
    { uri: "data:image/png;base64,iVBORw0KGgo=", name: "image-0.png" },
  ]);
});

test("只发图不给文字也合法，给个中性问句兜底", () => {
  const split = splitMessages([
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] },
  ]);
  assert.equal(split.prompt, "描述这张图片。");
  assert.equal(split.images.length, 1);
});

test("splitMessages refuses what this channel cannot carry", () => {
  // 这条渠道没有能力去网上取图：URL 要由调用方自己取好再内联进来。
  assert.throws(
    () => splitMessages([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }]),
    /取不了远程 URL/,
  );

  // 空 base64 必须报"图片是空的"，不能报"取不了远程 URL"——后者会把人引向
  // 完全错误的方向。真实成因：shell 里 `base64 <路径>` 路径写错、输出为空。
  assert.throws(
    () => splitMessages([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64," } }] }]),
    /base64 是空的/,
  );
  // 报错要带上第几张图与 url 开头，否则多图请求里你不知道是哪一张坏了。
  assert.throws(
    () => splitMessages([{ role: "user", content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,QQ==" } },
      { type: "image_url", image_url: { url: "ftp://nope" } },
    ] }]),
    /第 2 张图.*ftp:\/\/nope/s,
  );
  assert.throws(() => splitMessages([{ role: "user", content: "" }]), /no text content/);
});

test("the preamble is infrastructure only — the gateway imposes no style", () => {
  // An OpenAI caller who sends no system message expects the MODEL's default
  // behaviour. Shipping opinions like "do not show your reasoning" would be a
  // persona nobody asked for, applied invisibly.
  const preamble = readFileSync(
    fileURLToPath(new URL("../../opencode-sandbox/system.md", import.meta.url)),
    "utf8",
  );
  assert.match(preamble, /没有文件读写/, "the no-tools framing is load-bearing");
  assert.match(preamble, /不要去调用它/, "the one tool that exists must be told not to be used");
  for (const opinion of ["不复述问题", "不解释推理过程", "不输出计划"]) {
    assert.doesNotMatch(preamble, new RegExp(opinion), `style opinion leaked: ${opinion}`);
  }
});

test("composeSystem keeps the preamble AND the caller's system prompt", () => {
  // Not either/or: dropping the preamble when a caller sends a system message
  // is how a coding agent starts emitting tool-call blocks again.
  assert.equal(composeSystem("PREAMBLE", "海盗船长"), "PREAMBLE\n\n海盗船长\n");
  assert.equal(composeSystem("PREAMBLE", undefined), "PREAMBLE\n");
  assert.equal(composeSystem("  PREAMBLE  ", "  X  "), "PREAMBLE\n\nX\n");
});
