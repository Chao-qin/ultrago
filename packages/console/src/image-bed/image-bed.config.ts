import { BadRequestException, Injectable } from "@nestjs/common";
import { readFileSync } from "node:fs";
import type { GitHubImageBedConfig } from "./image-bed.types.js";

const DEFAULTS = { branch: "main", pathPrefix: "images", customDomain: "" };

/** 图床配置的唯一读取口：仓库根目录 `.env` 的 `IMAGE_BED_*`，桌面端另读
 *  `IMAGE_BED_CONFIG_PATH` 指向的用户数据文件（每次请求现读，改配置不必重启 Console）。 */
@Injectable()
export class ImageBedConfigService {
  get(): GitHubImageBedConfig {
    const config = this.tryGet();
    if (config) return config;
    throw new BadRequestException("图床未配置：请设置 IMAGE_BED_TOKEN / IMAGE_BED_OWNER / IMAGE_BED_REPO。");
  }

  tryGet(): GitHubImageBedConfig | null {
    const file = this.fileConfig();
    const config: GitHubImageBedConfig = {
      token: (file?.token ?? process.env.IMAGE_BED_TOKEN ?? "").trim(),
      owner: (file?.owner ?? process.env.IMAGE_BED_OWNER ?? "").trim(),
      repo: (file?.repo ?? process.env.IMAGE_BED_REPO ?? "").trim(),
      branch: (file?.branch ?? process.env.IMAGE_BED_BRANCH ?? DEFAULTS.branch).trim() || DEFAULTS.branch,
      pathPrefix: this.cleanPrefix(file?.pathPrefix ?? process.env.IMAGE_BED_PATH_PREFIX ?? DEFAULTS.pathPrefix),
      customDomain: (file?.customDomain ?? process.env.IMAGE_BED_CUSTOM_DOMAIN ?? "").trim().replace(/\/+$/, ""),
    };
    return config.token && config.owner && config.repo ? config : null;
  }

  private fileConfig(): Partial<Record<keyof GitHubImageBedConfig, string>> | null {
    const path = process.env.IMAGE_BED_CONFIG_PATH;
    if (!path) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      const pick = (key: string) => (typeof parsed[key] === "string" ? (parsed[key] as string) : undefined);
      return { token: pick("token"), owner: pick("owner"), repo: pick("repo"), branch: pick("branch"), pathPrefix: pick("pathPrefix"), customDomain: pick("customDomain") };
    } catch {
      return null;
    }
  }

  /** 当前生效配置，token 只留后四位。 */
  describe(): { source: "env" | "file" | null; owner: string; repo: string; branch: string; pathPrefix: string; customDomain: string; tokenHint: string } {
    const config = this.tryGet();
    return {
      source: config ? (process.env.IMAGE_BED_CONFIG_PATH ? "file" : "env") : null,
      owner: config?.owner ?? "",
      repo: config?.repo ?? "",
      branch: config?.branch ?? "",
      pathPrefix: config?.pathPrefix ?? "",
      customDomain: config?.customDomain ?? "",
      tokenHint: config?.token ? `…${config.token.slice(-4)}` : "",
    };
  }

  private cleanPrefix(raw: string): string {
    return raw.split("/").filter((segment) => segment && segment !== "." && segment !== "..").join("/");
  }
}
