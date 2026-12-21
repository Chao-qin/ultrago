/**
 * opencode upstream — a managed local server, reached over its own v2 HTTP API.
 *
 * It is still a DirectAdapter, but no longer because the answer arrives on
 * stdout. It is one because a single OpenAI request maps to several upstream
 * calls (create session → attach system instruction → generate → delete
 * session), and `HttpAdapter`'s one-request-one-response contract structurally
 * cannot express that.
 *
 * Why not `opencode run`: the prompt then travels through argv, and Linux caps
 * a single argv string at MAX_ARG_STRLEN (32 pages = 131072 bytes — measured on
 * the machine this came from: 131071 accepted, 131072 E2BIG). That ceiling has
 * nothing to do with opencode, which happily serves million-token models; it
 * was an artefact of the transport. Over HTTP the body carries it.
 *
 * Using a coding agent as a plain LLM still takes layers of isolation, each one
 * load-bearing:
 *
 *   1. `opencode-sandbox/opencode.json` defines the `llm` agent with v2
 *      `permissions`: every tool action is denied, `execute` (Code Mode) is
 *      denied, and only a `read` permission matching a sentinel that matches no
 *      file is allowed. That leaves exactly ONE tool definition (`read`) in the
 *      request. The free tier gate in opencode 2.6.4 still requires a non-empty
 *      tool set — empirically a single `glob`, `grep`, `question` or
 *      `todowrite` tool is refused with "Free usage limit reached … gateway",
 *      while the non-matching `read` definition is accepted. Actual reads are
 *      denied because the resource pattern cannot match anything, and the
 *      server's working directory is empty. Do not "tidy" this into zero tools
 *      or allow `read: *`.
 *   2. the server's working directory is a bare directory outside any repo,
 *      owned by `scripts/opencode.sh` — opencode v2 walks ancestor directories
 *      for project config and AGENTS.md/CLAUDE.md, so a cwd inside this repo
 *      leaks the entire CLAUDE.md into every prompt.
 *   3. `HOME` / `XDG_*` point at `scripts/.opencode-home`, also set by
 *      `scripts/opencode.sh`, keeping the developer's real config and session
 *      database out of the managed server. The script also sets
 *      `OPENCODE_DISABLE_CLAUDE_CODE=1`.
 *   4. the system prompt: the agent config carries only a tiny neutral system
 *      line (a non-empty `system` replaces opencode's own coding-agent prompt),
 *      while this adapter attaches the sandbox preamble + caller's system
 *      message as a session instruction entry (`PUT
 *      /api/experimental/session/:id/instructions/entries/bcp-system`). That
 *      keeps the preamble and per-channel `systemPreamble` / `preambleDir`
 *      options working per request.
 *
 * Authentication: `opencode serve` v2 requires HTTP Basic (username
 * `opencode`, password from `OPENCODE_SERVER_PASSWORD` or the random password
 * it prints at startup). `scripts/opencode.sh` generates a password and writes
 * it to `<state>/.opencode-password`; the adapter reads that file (and falls
 * back to env / the log line) so the two processes agree without exposing the
 * password in config.
 *
 * What goes in the preamble (`opencode-sandbox/system.md`) is infrastructure,
 * not style. It stops the model from emitting tool-call markup as prose and
 * stops the coding-agent framing from taking over. Caller system messages are
 * appended after it, verbatim, by `composeSystem`.
 *
 * There is no streaming: this adapter waits for the finished message. The
 * gateway re-cuts it as chunks for callers that asked to stream.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  openAiCompletion,
  RequestError,
  type ChannelConfig,
  type ChatRequest,
  type DirectAdapter,
  type JsonRecord,
} from "./types.js";

/**
 * Where the preamble lives. The directory is the SOURCE read by this adapter;
 * `scripts/opencode.sh` also copies the agent config into the managed server's
 * working directory once at start.
 */
const PREAMBLE_URL = new URL("../../opencode-sandbox/", import.meta.url);

/** Must agree with scripts/opencode.sh — that script owns the process and port. */
const DEFAULT_PORT = "11438";

/** Session instruction entry key used to carry preamble + caller system. */
const SYSTEM_INSTRUCTION_KEY = "bcp-system";

function optString(channel: ChannelConfig, key: string, fallback: string): string {
  const value = channel.options?.[key];
  return typeof value === "string" && value ? value : fallback;
}

/**
 * The managed server's root.
 *
 * Derived rather than configured: the port belongs to `scripts/opencode.sh`,
 * which reads the same env var. A channel CAN override with baseUrl, but the
 * zero-config case has to keep working — channels.json carries no URL for this
 * adapter and must not have to.
 */
function serverUrl(channel: ChannelConfig, env: NodeJS.ProcessEnv = process.env): string {
  if (channel.baseUrl) return channel.baseUrl.replace(/\/+$/, "");
  return `http://127.0.0.1:${env.BCP_LLM_OPENCODE_PORT || DEFAULT_PORT}`;
}

/** Runtime state directory shared with scripts/opencode.sh. */
function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BCP_LLM_STATE_DIR?.trim();
  return configured || fileURLToPath(new URL("../../scripts/", import.meta.url));
}

/**
 * The password for the managed server's HTTP Basic auth.
 *
 * Resolution order: explicit env (useful for a manually started server), the
 * file written by scripts/opencode.sh, then the `server password …` line an
 * unmanaged v2 server prints to its log. Returns undefined when none is found
 * (the caller then sends no auth header and a 401 gets a hint).
 */
export function resolveServerPassword(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.BCP_LLM_OPENCODE_PASSWORD?.trim() || env.OPENCODE_SERVER_PASSWORD?.trim();
  if (explicit) return explicit;
  const dir = stateDir(env);
  try {
    const fromFile = readFileSync(join(dir, ".opencode-password"), "utf8").trim();
    if (fromFile) return fromFile;
  } catch {
    // ENOENT on a server started before the password file existed — try the log.
  }
  try {
    const log = readFileSync(join(dir, ".opencode.log"), "utf8");
    const match = /^server password\s+(\S+)/m.exec(log);
    if (match) return match[1];
  } catch {
    // No log either — leave password undefined.
  }
  return undefined;
}

/**
 * `provider/model` — opencode addresses models by two fields, not one string.
 *
 * Split on the FIRST slash only: model ids legitimately contain more of them
 * (`openrouter/anthropic/claude-…`), and eating them would silently address the
 * wrong model rather than fail.
 */
export function splitModel(model: string): { providerID: string; modelID: string } {
  const cut = model.indexOf("/");
  if (cut <= 0 || cut === model.length - 1) {
    throw new RequestError(
      `opencode model must be "provider/model" (got ${JSON.stringify(model)}) — e.g. opencode/deepseek-v4.1-flash-free`,
    );
  }
  return { providerID: model.slice(0, cut), modelID: model.slice(cut + 1) };
}
type Image = { mime: string; url: string; filename: string };
type Split = { prompt: string; system?: string; images: Image[] };

// payload 用 `(.*)` 而不是 `(.+)`：空 payload 必须**匹配成功再被单独判掉**。
// 用 `(.+)` 时它匹配失败，会掉进下面那句"取不了远程 URL"——而实际原因是图片
// 是空的（最常见的成因是 shell 里 `base64 <路径>` 路径写错、输出为空）。
// 一句把人引向完全错误方向的报错，比没有报错更费时间。
const DATA_URI = /^data:([^;,]*);base64,(.*)$/s;

/**
 * Validate a data: URI and describe it as a FilePartInput.
 *
 * The bytes are decoded ONLY to prove they decode — the URI itself is what gets
 * sent, so nothing is written to disk any more. The checks stay because each one
 * corresponds to a mistake that actually happened and cost real time to diagnose.
 */
function toImagePart(url: unknown, index: number): Image {
  const where = `messages 里第 ${index + 1} 张图`;
  if (typeof url !== "string") throw new RequestError(`${where}缺少 url`);
  const match = DATA_URI.exec(url);
  if (!match) {
    // 这条渠道没有能力去网上取图：URL 要由调用方自己取好再内联进来。
    throw new RequestError(
      `${where}不是 base64 的 data: URI（这条渠道取不了远程 URL，url 开头是 ${JSON.stringify(url.slice(0, 40))}）`,
    );
  }
  const payload = match[2].trim();
  if (!payload) {
    throw new RequestError(
      `${where}的 base64 是空的 —— 多半是生成请求时图片没读到（比如 shell 里 base64 的路径写错了）`,
    );
  }
  const mime = match[1] || "image/png";
  if (!Buffer.from(payload, "base64").length) {
    throw new RequestError(`${where}的 base64 解不出任何字节`);
  }
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "png";
  return { mime, url, filename: `image-${index}.${ext}` };
}

/**
 * Split an OpenAI conversation into the system prompt and the single prompt
 * opencode takes.
 *
 * System turns are kept SEPARATE rather than folded into the user text: they
 * belong in the system field, where the model treats them as instructions
 * rather than as something the user said.
 */
export function splitMessages(messages: unknown[]): Split {
  const parts: string[] = [];
  const system: string[] = [];
  const images: Image[] = [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const message = raw as JsonRecord;
    const content = message.content;
    const role = typeof message.role === "string" ? message.role : "user";

    // 多模态：文本拼进提示词，图片作为 file part 原样带上去。
    if (Array.isArray(content)) {
      const text: string[] = [];
      for (const entry of content) {
        if (!entry || typeof entry !== "object") continue;
        const part = entry as JsonRecord;
        if (part.type === "text" && typeof part.text === "string") text.push(part.text);
        else if (part.type === "image_url") {
          images.push(toImagePart((part.image_url as JsonRecord | undefined)?.url, images.length));
        }
      }
      const joined = text.join("");
      if (joined) {
        if (role === "system") system.push(joined);
        else if (role === "user") parts.push(joined);
        else parts.push(`[${role}]\n${joined}`);
      }
      continue;
    }

    if (typeof content !== "string" || !content) continue;
    if (role === "system") system.push(content);
    else if (role === "user") parts.push(content);
    else parts.push(`[${role}]\n${content}`);
  }
  const prompt = parts.join("\n\n").trim();
  // 只发图不给提示词是合法的（"这是什么"式的调用），给个中性问句兜底。
  if (!prompt && images.length === 0) throw new RequestError("no text content to send");
  return {
    prompt: prompt || "描述这张图片。",
    images,
    ...(system.length ? { system: system.join("\n\n") } : {}),
  };
}

/**
 * The effective system prompt: infrastructure preamble, then the caller's.
 *
 * Composed rather than chosen between, so there is ONE code path. Two paths
 * would mean a request behaves differently depending on whether it happened to
 * carry a system message — and it was the no-system path that silently applied
 * the gateway's own style preferences.
 */
export function composeSystem(preamble: string, callerSystem: string | undefined): string {
  const parts = [preamble.trim()];
  if (callerSystem) parts.push(callerSystem.trim());
  return `${parts.filter(Boolean).join("\n\n")}\n`;
}

/** Test seam — production talks to the real server. */
export type ServerCall = (
  method: string,
  url: string,
  body: JsonRecord | undefined,
  signal: AbortSignal,
  password?: string,
) => Promise<JsonRecord>;

/**
 * Turn opencode's structured error body into one readable line.
 *
 * v2 answers failures with JSON like
 *   {"_tag":"ServiceUnavailableError","message":"Model unavailable: …"}
 * or invalid-request shapes with an extra `field`. Surfacing `_tag` + message
 * keeps upstream causes distinguishable — an unreachable model, a rate limit,
 * an auth failure and a bad image are not one generic sentence.
 */
function formatErrorBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "(empty response body)";
  try {
    const parsed = JSON.parse(trimmed) as JsonRecord;
    const tag =
      typeof parsed._tag === "string"
        ? parsed._tag
        : typeof parsed.name === "string"
          ? parsed.name
          : "";
    const message = typeof parsed.message === "string" ? parsed.message : "";
    const field = typeof parsed.field === "string" ? ` (field: ${parsed.field})` : "";
    if (tag && message) return `${tag}: ${message}${field}`;
    if (message) return `${message}${field}`;
  } catch {
    // Not JSON — fall through to the raw snippet.
  }
  return trimmed.slice(0, 500);
}

const serverCall: ServerCall = async (method, url, body, signal, password) => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (password) {
    headers.Authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    });
  } catch (error) {
    // The server is managed by scripts/opencode.sh, so "cannot connect" has one
    // overwhelmingly likely cause and one fix. Saying so beats "fetch failed".
    throw new Error(
      `opencode server unreachable at ${url} (${error instanceof Error ? error.message : String(error)}) — ` +
        `start it with: pnpm --filter @bcp/llm start`,
    );
  }
  const text = await res.text();
  if (!res.ok) {
    const authHint =
      res.status === 401 && !password
        ? " (no server password found — run scripts/opencode.sh, or set BCP_LLM_OPENCODE_PASSWORD)"
        : "";
    throw new Error(`opencode server returned HTTP ${res.status}${authHint}: ${formatErrorBody(text)}`);
  }
  // 204 / empty body is legal for DELETE and PUT replies.
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as JsonRecord;
  } catch {
    throw new Error(`opencode server returned non-JSON: ${text.slice(0, 200)}`);
  }
};

/** Unwrap v2 `{ data: … }` envelopes; anything else is treated as empty. */
function dataOf(envelope: JsonRecord): JsonRecord {
  const data = envelope.data;
  return data && typeof data === "object" && !Array.isArray(data) ? (data as JsonRecord) : {};
}

/**
 * Token counts, when the server reports them.
 *
 * opencode reports `{input, output, reasoning, cache:{read, write}}`, and
 * **`input` excludes everything the cache served**. OpenAI's `prompt_tokens` is
 * the opposite convention: it INCLUDES cached tokens, with the cached share
 * broken out under `prompt_tokens_details`. Mapping `input` straight across
 * understates the prompt by however much was cached — measured on one 252KB
 * prompt sent twice:
 *
 *   cold: input=57646 cache.read=4096   → real prompt 61742
 *   warm: input=29055 cache.read=32768  → real prompt 61823
 *   fully warm (via the gateway): input=1
 *
 * Absent or malformed stays absent: inventing a zero would drag every average
 * and total in the console down, which is worse than an empty column.
 */
function usageOf(data: JsonRecord): JsonRecord | undefined {
  const t = data.tokens;
  if (!t || typeof t !== "object" || Array.isArray(t)) return undefined;
  const tokens = t as JsonRecord;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const cache = tokens.cache && typeof tokens.cache === "object" ? (tokens.cache as JsonRecord) : {};

  const input = num(tokens.input);
  const output = num(tokens.output);
  if (input === undefined && output === undefined) return undefined;

  const cachedRead = num(cache.read) ?? 0;
  const cachedWrite = num(cache.write) ?? 0;
  const reasoning = num(tokens.reasoning) ?? 0;
  const promptTokens = (input ?? 0) + cachedRead + cachedWrite;
  // OpenAI counts reasoning inside completion_tokens, not beside it.
  const completionTokens = (output ?? 0) + reasoning;

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    // Summed rather than taken from a server total: a self-consistent sum is
    // the one that still adds up.
    total_tokens: promptTokens + completionTokens,
    ...(cachedRead > 0 ? { prompt_tokens_details: { cached_tokens: cachedRead } } : {}),
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
}

export function createOpenCodeAdapter(call: ServerCall = serverCall): DirectAdapter {
  return {
    name: "opencode",
    kind: "direct",

    options: [
      { key: "agent", type: "string" },
      { key: "variant", type: "string" },
      { key: "preambleDir", type: "string" },
      { key: "systemPreamble", type: "string" },
    ],

    async probe(channel: ChannelConfig, signal: AbortSignal) {
      await call("GET", `${serverUrl(channel)}/api/session`, undefined, signal, resolveServerPassword());
    },

    async invoke(req: ChatRequest, channel: ChannelConfig, signal: AbortSignal) {
      const { prompt, system, images } = splitMessages(req.messages);
      const preambleDir = optString(channel, "preambleDir", fileURLToPath(PREAMBLE_URL));
      const preamble = optString(
        channel,
        "systemPreamble",
        readFileSync(join(preambleDir, "system.md"), "utf8"),
      );
      const instruction = composeSystem(preamble, system);
      const root = serverUrl(channel);
      const password = resolveServerPassword();

      const { providerID, modelID } = splitModel(channel.model);
      const variant = optString(channel, "variant", "");
      const model: JsonRecord = {
        id: modelID,
        providerID,
        ...(variant ? { variant } : {}),
      };

      // A FRESH session per request, deleted when done. The OpenAI protocol is
      // stateless — the caller re-sends the whole conversation every time — so
      // reusing a session would mean the same request answers differently
      // depending on hidden history, and two callers sharing this channel would
      // contaminate each other. The session is an envelope, not a memory.
      const created = await call(
        "POST",
        `${root}/api/session`,
        { agent: optString(channel, "agent", "llm"), model },
        signal,
        password,
      );
      const sessionID = typeof dataOf(created).id === "string" ? (dataOf(created).id as string) : "";
      if (!sessionID) {
        throw new Error(`opencode server did not return a session id (got ${JSON.stringify(created).slice(0, 200)})`);
      }

      const sessionPath = `${root}/api/session/${encodeURIComponent(sessionID)}`;
      let reply: JsonRecord;
      try {
        // Preamble + caller system travel as a session instruction entry. The
        // agent's own system prompt stays tiny/neutral so per-channel
        // preamble options still work and so the coding-agent base prompt is
        // replaced rather than appended to.
        await call(
          "PUT",
          `${root}/api/experimental/session/${encodeURIComponent(sessionID)}/instructions/entries/${SYSTEM_INSTRUCTION_KEY}`,
          { value: instruction },
          signal,
          password,
        );
        const files = images.map((img) => ({ uri: img.url, name: img.filename }));
        reply = await call(
          "POST",
          `${sessionPath}/generate`,
          {
            prompt,
            ...(files.length ? { files } : {}),
          },
          signal,
          password,
        );
      } finally {
        // Best-effort: a failed cleanup must not turn a good answer into an
        // error. Fresh timeout so an aborted caller still gets its session
        // reaped; a leak here would accumulate rows in our isolated DB.
        await call("DELETE", sessionPath, undefined, AbortSignal.timeout(5000), password).catch(() => undefined);
      }

      const data = dataOf(reply);
      const content = typeof data.text === "string" ? data.text.trim() : "";
      if (!content) {
        throw new Error(
          `opencode returned no output (channel=${channel.id}, model=${channel.model})` +
            "，且 HTTP 响应里没有可用的 text",
        );
      }
      const usage = usageOf(data);
      return openAiCompletion({ model: channel.id, content, ...(usage ? { usage } : {}) });
    },
  };
}

export const openCodeAdapter = createOpenCodeAdapter();
