import { IMAGE_BED, type ImageBed } from "./image-bed.types.js";
import { MiniToolsImageBed } from "./mini-tools.js";
import { Module } from "@nestjs/common";
import { ImageBedController } from "./image-bed.controller.js";
import { ImageBedService } from "./image-bed.service.js";
import { ImageBedConfigService } from "./image-bed.config.js";
import { GitHubImageBedService } from "./github-image-bed.service.js";

@Module({
  controllers: [ImageBedController],
  providers: [ImageBedConfigService, GitHubImageBedService, ImageBedService, {
    provide: IMAGE_BED,
    inject: [GitHubImageBedService],
    useFactory(github: GitHubImageBedService): ImageBed {
      switch (process.env.IMAGE_BED_PROVIDER?.trim() || "github") {
        case "github": return github;
        case "mini-tools": return new MiniToolsImageBed();
        default: throw new Error("IMAGE_BED_PROVIDER 必须为 github 或 mini-tools");
      }
    },
  }],
  exports: [ImageBedService],
})
export class ImageBedModule {}
