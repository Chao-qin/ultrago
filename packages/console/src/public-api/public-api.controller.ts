import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Query, Res, StreamableFile, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { PublicApiGuard } from "./public-api.guard.js";
import { PublicApiService } from "./public-api.service.js";
import { LoopbackGuard } from "../settings/loopback.guard.js";

/** Console-side key management. Backed by the same process-local API as the
 *  rest of the console (not part of the external `/api/v1` surface).
 *  Restricted to loopback, like every other credential-management endpoint:
 *  the console binds 0.0.0.0 without an auth layer, so otherwise a LAN caller
 *  could mint/revoke keys and bypass the public API's own guard. */
@Controller("api/public-api")
@UseGuards(LoopbackGuard)
export class PublicApiKeysController {
  constructor(@Inject(PublicApiService) private readonly api: PublicApiService) {}

  @Get("keys")
  listKeys() {
    return this.api.listKeys();
  }

  @Post("keys")
  createKey(@Body() body: { name?: unknown }) {
    return this.api.createKey(body?.name);
  }

  @Delete("keys/:id")
  revokeKey(@Param("id") id: string) {
    return this.api.revokeKey(id);
  }
}

/** External HTTP API. Every route requires a valid API key. */
@Controller("api/v1")
@UseGuards(PublicApiGuard)
export class PublicApiController {
  constructor(@Inject(PublicApiService) private readonly api: PublicApiService) {}

  @Get("books")
  listBooks() {
    return this.api.listBooks();
  }

  @Get("books/:id")
  getBook(@Param("id") id: string) {
    return this.api.getBook(id);
  }

  @Post("books/:id/run")
  @HttpCode(202)
  runBook(
    @Param("id") id: string,
    @Body() body: { params?: unknown; mode?: unknown; dedupeKey?: unknown },
  ) {
    return this.api.runBook(id, body);
  }

  @Get("runs/:id")
  getBookRun(@Param("id") id: string) {
    return this.api.getBookRun(id);
  }

  @Get("flows")
  listFlows() {
    return this.api.listFlows();
  }

  @Get("flows/:id")
  getFlow(@Param("id") id: string) {
    return this.api.getFlow(id);
  }

  @Post("flows/:id/run")
  @HttpCode(202)
  runFlow(
    @Param("id") id: string,
    @Body() body: { params?: unknown; mode?: unknown; dedupeKey?: unknown },
  ) {
    return this.api.runFlow(id, body);
  }

  @Get("flow-runs/:id")
  getFlowRun(@Param("id") id: string) {
    return this.api.getFlowRun(id);
  }

  /** Stop a live flow run. Returns the settled run. */
  @Post("flow-runs/:id/cancel")
  @HttpCode(200)
  cancelFlowRun(@Param("id") id: string) {
    return this.api.cancelFlowRun(id);
  }

  /** Resume a failed flow run as a new child run; returns the child. */
  @Post("flow-runs/:id/resume")
  @HttpCode(200)
  resumeFlowRun(@Param("id") id: string) {
    return this.api.resumeFlowRun(id);
  }

  @Get("flow-runs/:id/form")
  getFlowForm(@Param("id") id: string) {
    return this.api.getFlowForm(id);
  }

  /** Submit the paused form node and continue the flow. */
  @Post("flow-runs/:id/form")
  @HttpCode(200)
  submitFlowForm(
    @Param("id") id: string,
    @Body() body: { nodeId?: unknown; values?: unknown },
  ) {
    return this.api.submitFlowForm(id, body);
  }

  @Get("flow-runs/:id/review")
  getFlowReview(@Param("id") id: string) {
    return this.api.getFlowReview(id);
  }

  /** Submit a paused review node's decision (and optional edited document). */
  @Post("flow-runs/:id/review")
  @HttpCode(200)
  submitFlowReview(
    @Param("id") id: string,
    @Body() body: { nodeId?: unknown; action?: unknown; document?: unknown; note?: unknown },
  ) {
    return this.api.submitFlowReview(id, body);
  }

  @Get("schema-records")
  listSchemaRecords(@Query() query: {
    schemaName?: string;
    source?: string;
    sourcePrefix?: string;
    limit?: string;
    offset?: string;
  }) {
    return this.api.listSchemaRecords(query);
  }

  @Get("schema-records/:id/content")
  async schemaRecordContent(
    @Param("id") id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const content = await this.api.readSchemaRecordContent(id);
    response.setHeader("Content-Type", content.contentType);
    response.setHeader("Content-Length", String(content.body.length));
    return new StreamableFile(content.body);
  }

  @Get("schema-records/:id")
  getSchemaRecord(@Param("id") id: string) {
    return this.api.getSchemaRecord(id);
  }
}
