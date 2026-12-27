/**
 * BrowserDispatcher — the single entry point for every ordinary browser RPC
 * (MCP tools, InternalRunner, playback, evidence, cleanup). Callers must never
 * reach for RpcBridge / rawCall / ws.callBrowser directly: this class owns the
 * readiness gate (dispatch → ensureBrowserReady → probe → forward).
 *
 * Target selection stays in the callers (MCP session target, run target,
 * backend default) — dispatch takes an already-resolved BrowserTarget. Probe
 * results are cached briefly so a burst of tool calls doesn't re-probe every
 * time; the cache is per-instance and invalidated on disconnect.
 */
import {
  browserError,
  type BrowserError,
  type BrowserProbe,
  type BrowserTarget,
  type RpcContracts,
} from "@bcp/shared";
import { RpcMethod } from "@bcp/shared";
import { BrowserSetupService } from "./browser-setup-service.js";
import { WsServer } from "./ws-server.js";
import { createSystemFocus, wantsSystemFocusRestore, type SystemFocusController } from "./system-focus.js";

const PROBE_TTL_MS = 5_000;

export class BrowserDispatcher {
  private readonly probeCache = new Map<string, { at: number; probe: BrowserProbe }>();

  constructor(
    private readonly ws: WsServer,
    private readonly setup: BrowserSetupService,
    private readonly systemFocus: SystemFocusController = createSystemFocus(),
  ) {}

  /** Three-layer target resolution (spec §3.2): explicit target wins; then the
   * caller's session/run target; then the backend default. Nothing resolvable
   * → target_required (never guess by browser kind). */
  resolveTarget(explicit?: BrowserTarget, sessionTarget?: BrowserTarget | null): BrowserTarget {
    if (explicit) return explicit;
    if (sessionTarget) return sessionTarget;
    const def = this.ws.current();
    if (def) return def;
    // One ready browser is not a guess — there is nothing to choose between.
    // This is the path flow/book runs take: they never carry a session target,
    // and without this fallback a machine with exactly one connected browser
    // still failed every browser step with target_required (2026-12-22: the
    // 1688 采集 book failed at step 0 from a flow while the same book ran fine
    // when driven from an MCP session, because that session had called
    // use_browser).
    const instances = this.ws.listInstances();
    const ready = instances.filter((instance) => instance.ready);
    if (ready.length === 1) return ready[0].target;
    // A session that exists but has not finished its handshake is still the
    // only candidate; ensureReady() below completes the handshake. Without
    // this, a run started while the extension was re-registering got
    // target_required even though the browser was connected a second later.
    if (instances.length === 1) return instances[0].target;
    throw browserError(
      "target_required",
      `no browser target (connected=${instances.length}, ready=${ready.length}) — call launch_browser / use_browser first (or wait for one to connect)`,
      { retryable: false },
    );
  }

  /** The ONLY path for ordinary browser RPCs. Ensures the target is ready
   * (authenticated + probed), then forwards. Never re-probes more often than
   * the TTL. */
  async dispatch<T = unknown>(target: BrowserTarget, method: RpcMethod, params: Record<string, unknown>): Promise<T> {
    await this.ensureReady(target);
    if (method !== RpcMethod.NewWindow || !wantsSystemFocusRestore(params)) {
      return this.ws.callBrowser<T>(method, params, target);
    }
    // OS focus restoration is best-effort and must never alter the browser
    // result or error: capture/restore failures degrade to a no-op.
    const foreground = await this.systemFocus.capture().catch(() => null);
    // When the user was already in this browser, restoring only the OS app
    // (Chrome) cannot tell the browser which of its windows to raise: the
    // newly-created task window would stay in front. Snapshot the focused
    // window's active tab and bring it back after window creation too.
    const previousTabId = await this.focusedChromeTabId(target);
    try {
      return await this.ws.callBrowser<T>(method, params, target);
    } finally {
      if (previousTabId != null) {
        await this.ws.callBrowser(RpcMethod.SwitchTab, { tabId: previousTabId, focusWindow: true }, target).catch(() => undefined);
      }
      await this.systemFocus.restore(foreground).catch(() => false);
    }
  }

  /** Active tab of the browser window that had OS focus before NewWindow.
   * Null when no browser window was focused (the user was in another app) or
   * the read is unavailable — both are safe no-ops for the caller. */
  private async focusedChromeTabId(target: BrowserTarget): Promise<number | null> {
    try {
      const listed = await this.ws.callBrowser<{
        windows?: Array<{ windowId: number; activeTabId?: number | null }>;
        focusedWindowId?: number | null;
      }>(RpcMethod.ListWindows, {}, target);
      if (listed.focusedWindowId == null) return null;
      return listed.windows?.find((w) => w.windowId === listed.focusedWindowId)?.activeTabId ?? null;
    } catch {
      return null;
    }
  }

  /** Typed convenience for contract methods. */
  dispatchRpc<M extends RpcMethod>(target: BrowserTarget, method: M, params: RpcContracts[M]["params"]): Promise<RpcContracts[M]["result"]> {
    return this.dispatch<RpcContracts[M]["result"]>(target, method, params as Record<string, unknown>);
  }

  /** Ensure authenticated session + successful bootstrap probe. The probe is
   * cached per instance for PROBE_TTL_MS so tool bursts don't pay 2 RPCs each. */
  async ensureReady(target: BrowserTarget): Promise<BrowserProbe> {
    if (process.env.BCP_DESKTOP === '1' && !this.ws.isReady(target)) {
      throw browserError('browser_unavailable', 'selected browser is offline; choose or reconnect it in the desktop client', { retryable: true });
    }
    const cached = this.probeCache.get(target.instanceId);
    if (cached && Date.now() - cached.at < PROBE_TTL_MS && cached.probe.ok) {
      return cached.probe;
    }
    await this.setup.ensureBrowserReady(target);
    const probe = await this.bootstrapProbe(target);
    this.probeCache.set(target.instanceId, { at: Date.now(), probe });
    return probe;
  }

  /** The controlled probe path — forwarded to the setup service (which owns
   * the only authenticated list_windows/list_tabs call). No recursion. */
  async bootstrapProbe(target: BrowserTarget): Promise<BrowserProbe> {
    return this.setup.bootstrapProbe(target);
  }

  /** Invalidate a target's probe cache (disconnect, manual re-setup). */
  invalidate(instanceId: string): void {
    this.probeCache.delete(instanceId);
  }

  /** Translate an unknown error into the structured BrowserError shape for
   * API/MCP surfaces that need a code. */
  static toError(e: unknown): BrowserError {
    if (e && typeof e === "object" && "code" in e && typeof (e as BrowserError).code === "string") {
      return e as BrowserError;
    }
    const msg = e instanceof Error ? e.message : String(e);
    const retryable = /timeout|not connected|disconnected|retry/i.test(msg);
    return browserError("internal_error", msg, { retryable });
  }
}
