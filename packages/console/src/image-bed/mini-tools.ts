import { BadGatewayException, BadRequestException, NotFoundException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ImageBed, UploadOptions, UploadResult, FileEntry } from "./image-bed.types.js";

const mime = new Map(Object.entries({
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
}));
const maxBytes = 5 * 1024 * 1024;
const durations = ["1-day", "7-day", "30-day", "permanent"];
const fail = (error_code: string, error: string): UploadResult => ({ success: false, error_code, error });

interface ApiResponse {
  success: boolean;
  uploaded?: (RecordData & { success: boolean })[];
  records?: RecordData[];
  next_cursor?: string | null;
  deleted?: { key: string };
}

interface RecordData {
  key: string;
  size: number;
  url: string;
  expires_at?: string | null;
}

function checkedKey(key: string) {
  if (typeof key !== "string" || !/^(1-day|7-day|30-day|permanent)\/[\w-][\w.-]*$/.test(key)) {
    throw new BadRequestException("无效的 Mini Tools 图片路径");
  }
  return key;
}

function entry(row: RecordData): FileEntry {
  const key = checkedKey(row.key);
  if (row.url !== `https://pub.mini-tools.uk/${key}` || !Number.isSafeInteger(row.size)) {
    throw new BadGatewayException("Mini Tools 图片记录异常");
  }
  return { path: key, name: path.basename(key), size: row.size, cdn_url: row.url, download_url: row.url };
}

export class MiniToolsImageBed implements ImageBed {
  private readonly user = process.env.MTU_API_USER_ID?.trim();
  private readonly key = process.env.MTU_API_KEY?.trim();
  private readonly duration = process.env.MTU_DURATION?.trim() || "7-day";

  limits() { return { maxBytes, extensions: [...mime.keys()] }; }
  describe() {
    return { provider: "mini-tools", duration: this.duration, source: this.user && this.key ? "env" : null };
  }

  private async request(route: string, init: RequestInit = {}) {
    if (!this.user || !this.key) throw new BadRequestException("Mini Tools 凭证未配置");
    try {
      return await fetch("https://api.mini-tools.uk/v1/" + route, {
        ...init, redirect: "error", signal: AbortSignal.timeout(30000),
        headers: { ...init.headers, "X-API-User-ID": this.user, Authorization: "Bearer " + this.key },
      });
    } catch {
      throw new BadGatewayException("Mini Tools 网络请求失败");
    }
  }

  async verify() {
    if (!durations.includes(this.duration)) return { valid: false, error: "MTU_DURATION 无效" };
    try {
      const res = await this.request("usage");
      if (res.ok && (await res.json() as ApiResponse).success === true) return { valid: true, source: "env" as const };
      return { valid: false, error: `Mini Tools HTTP ${res.status}` };
    } catch {
      return { valid: false, error: "请检查 Mini Tools 凭证和网络" };
    }
  }

  async upload({ bytes, filename }: { bytes: Buffer; filename: string }, options: UploadOptions = {}): Promise<UploadResult> {
    if (!this.user || !this.key || !durations.includes(this.duration)) return fail("BED_NOT_CONFIGURED", "请检查 Mini Tools 凭证和保留期");
    // Product preprocessing supplies GitHub overwrite hints. Mini Tools assigns
    // its own paths and deduplicates retries using the logical request ID.
    const id = options.idempotencyKey;
    if (id && !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return fail("UNKNOWN_ERROR", "无效的幂等键");
    if (bytes.length > maxBytes) return fail("FILE_TOO_LARGE", "单图上限 5 MB");
    const type = mime.get(path.extname(filename).toLowerCase());
    if (!type || !bytes.length) return fail("INVALID_FILE_TYPE", "仅支持非空 JPG、PNG、GIF 和 WebP");
    const form = new FormData();
    form.append("duration", this.duration);
    form.append("file", new Blob([new Uint8Array(bytes)], { type }), path.basename(filename));
    try {
      const res = await this.request("upload", { method: "POST", body: form, headers: id ? { "Idempotency-Key": id } : {} });
      if (!res.ok) {
        const code = [401, 403].includes(res.status) ? "TOKEN_INVALID" : res.status === 429 ? "RATE_LIMITED" :
          res.status >= 500 ? "NETWORK_ERROR" : "UNKNOWN_ERROR";
        return fail(code, `Mini Tools HTTP ${res.status}`);
      }
      const row = (await res.json() as ApiResponse).uploaded?.[0];
      if (!row || row.success !== true) return fail("UNKNOWN_ERROR", "Mini Tools 未返回成功记录");
      const file = entry(row);
      return { success: true, cdn_url: file.cdn_url, download_url: file.download_url, remote_path: file.path,
        markdown: `![](${file.cdn_url})`, size: file.size, expires_at: row.expires_at };
    } catch (e) {
      return fail(e instanceof BadGatewayException ? "NETWORK_ERROR" : "UNKNOWN_ERROR", "Mini Tools 上传或解析失败");
    }
  }

  async uploadFile(file: string, options: UploadOptions = {}) {
    try {
      const info = await stat(file);
      if (!info.isFile()) return fail("FILE_NOT_FOUND", "需要普通文件");
      if (info.size > maxBytes) return fail("FILE_TOO_LARGE", "单图上限 5 MB");
      return this.upload({ bytes: await readFile(file), filename: path.basename(file) }, options);
    } catch {
      return fail("FILE_NOT_FOUND", "无法读取图片");
    }
  }

  async uploadBatch(files: string[], options: UploadOptions = {}) {
    const results = [];
    for (const [index, file] of files.entries()) {
      const idempotencyKey = options.idempotencyKey
        ? createHash("sha256").update(`${options.idempotencyKey}:${index}`).digest("hex")
        : undefined;
      results.push({ file, ...await this.uploadFile(file, { ...options, idempotencyKey }) });
    }
    const success = results.filter(r => r.success).length;
    return { results, summary: { total: files.length, success, failed: files.length - success } };
  }

  private async *records() {
    let cursor = "";
    const seen = new Set<string>();
    do {
      const res = await this.request("images?limit=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
      if (!res.ok) throw new BadGatewayException(`Mini Tools HTTP ${res.status}`);
      const data = await res.json() as ApiResponse;
      if (!data.success || !Array.isArray(data.records)) throw new BadGatewayException("Mini Tools 列表异常");
      for (const row of data.records) yield entry(row);
      cursor = data.next_cursor ?? "";
      if (cursor && seen.has(cursor)) throw new BadGatewayException("Mini Tools 分页异常");
      seen.add(cursor);
    } while (cursor);
  }

  async list(prefix = "") {
    const files = [];
    for await (const file of this.records()) if (file.path.startsWith(prefix)) files.push(file);
    return files;
  }

  async stat(key: string) {
    checkedKey(key);
    for await (const file of this.records()) if (file.path === key) return file;
    return null;
  }

  async download(key: string) {
    const file = await this.stat(key);
    if (!file) throw new NotFoundException();
    const res = await fetch(file.cdn_url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new BadGatewayException("Mini Tools 下载失败");
    return { bytes: Buffer.from(await res.arrayBuffer()), filename: file.name,
      contentType: mime.get(path.extname(file.name).toLowerCase()) ?? "application/octet-stream" };
  }

  async remove(key: string) {
    const res = await this.request("images/" + checkedKey(key), { method: "DELETE" });
    const result = res.ok ? await res.json().catch(() => null) as ApiResponse | null : null;
    return { success: result?.success === true && result.deleted?.key === key, remote_path: key };
  }
}
