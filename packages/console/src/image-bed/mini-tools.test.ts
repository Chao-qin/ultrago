import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import express from "express";
import { isSecretKey } from "../settings/env-file.js";
import { ImageBedModule } from "./image-bed.module.js";
import { MiniToolsImageBed } from "./mini-tools.js";

test("Mini Tools API key is masked in settings", () => {
  assert.equal(isSecretKey("MTU_API_KEY"), true);
});

test("Mini Tools via Console HTTP: multipart, metadata, download, deletion and errors", async t => {
  const env = process.env;
  process.env = { ...env, IMAGE_BED_PROVIDER: "mini-tools", MTU_API_USER_ID: "test",
    MTU_API_KEY: randomUUID(), MTU_DURATION: "1-day" };
  t.after(() => { process.env = env; });
  const app = await NestFactory.create(ImageBedModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  app.use("/api/files/upload", express.raw({ type: "*/*" }));
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl() + "/api/files";
  const http = globalThis.fetch;
  const key = "1-day/image.png";
  const url = "https://pub.mini-tools.uk/" + key;
  const row = { key, url, size: 3, success: true, expires_at: "tomorrow" };
  const calls: string[] = [];
  let status = 201;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    calls.push(input);
    if (input === url) {
      assert.equal(init.headers, undefined);
      return new Response("png");
    }
    assert.equal(input.startsWith("https://api.mini-tools.uk/v1/"), true);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-API-User-ID"), "test");
    assert.ok(headers.get("authorization") === "Bearer " + process.env.MTU_API_KEY);
    if (input.endsWith("/upload")) {
      assert.equal(headers.get("idempotency-key"), "retry-1");
      const form = init.body as FormData;
      assert.equal(form.get("duration"), "1-day");
      assert.equal(await (form.get("file") as Blob).text(), "png");
      return Response.json({ uploaded: [row] }, { status });
    }
    if (init.method === "DELETE") {
      assert.ok(input.endsWith("/images/" + key));
      if (status === 204) return new Response(null, { status });
      return Response.json({ success: true, deleted: row });
    }
    return Response.json({ success: true, records: [row], next_cursor: null });
  });
  const json = async (route: string, init?: RequestInit) => JSON.parse(await (await http(base + route, init)).text());
  assert.equal((await json("/config")).provider, "mini-tools");
  assert.equal((await json("/verify")).valid, true);
  const upload = () => json("/upload?filename=a.png&overwrite=true&subDir=products", { method: "POST", body: "png", headers: { "Idempotency-Key": "retry-1" } });
  const result = await upload();
  assert.equal(result.cdn_url, url);
  assert.equal(result.expires_at, row.expires_at);
  assert.equal(result.remote_path, key);
  assert.equal(await (await http(base + "/download?path=" + key)).text(), "png");
  assert.equal((await json("?path=" + key, { method: "DELETE" })).success, true);
  status = 204;
  assert.equal((await json("?path=" + key, { method: "DELETE" })).success, false);
  status = 207;
  assert.equal((await upload()).success, true);
  status = 429;
  assert.equal((await upload()).error_code, "RATE_LIMITED");
  const count = calls.length;
  const bed = new MiniToolsImageBed();
  assert.equal((await bed.upload({ bytes: Buffer.alloc(5242881), filename: "a.jpg" })).error_code, "FILE_TOO_LARGE");
  assert.equal((await bed.upload({ bytes: Buffer.from("x"), filename: "a.svg" })).success, false);
  await assert.rejects(bed.remove("1-day/../x"));
  assert.equal(calls.length, count);
});

test("batch retries keep a distinct stable key for each file", async t => {
  const bed = new MiniToolsImageBed();
  const upload = t.mock.method(bed, "uploadFile", async () => ({ success: true }));
  const run = () => bed.uploadBatch(["a.png", "b.png"], { idempotencyKey: "batch" });
  await run();
  await run();
  const keys = upload.mock.calls.map(call => call.arguments[1]?.idempotencyKey);
  assert.ok(keys[0] && keys[1]);
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(keys.slice(0, 2), keys.slice(2));
});
