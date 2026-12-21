import type { RequestHandler } from "express";

/**
 * Requests the desktop build refuses even from a caller that holds the desktop token.
 *
 * Settings stay owned by the desktop setup page, and its ingress refuses them too. But that token is also handed to
 * MCP clients (`/__desktop/mcp`), and a caller holding it can reach this port directly, so the rule is enforced here
 * too. LLM channel/alias/limit/model configuration is shared with the CLI/web console and is allowed.
 * Keep it in step with packages/desktop/src/ingress.mjs.
 */
export function desktopRefusal(_method: string, path: string): string | undefined {
  if (process.env.BCP_DESKTOP !== "1") return undefined;
  // Express matches routes case-insensitively, so the check must too.
  const route = path.toLowerCase();
  if (route.startsWith("/api/settings")) return "请在客户端的准备与连接页面管理设置。";
  return undefined;
}

export const desktopPolicyGuard: RequestHandler = (req, res, next) => {
  const message = desktopRefusal(req.method, req.path);
  if (message) {
    res.status(409).json({ message });
    return;
  }
  next();
};
