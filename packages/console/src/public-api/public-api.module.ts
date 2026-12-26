import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module.js";
import { RunsModule } from "../runs/runs.module.js";
import { FlowsModule } from "../flows/flows.module.js";
import { RecordsModule } from "../records/records.module.js";
import { PublicApiService } from "./public-api.service.js";
import { PublicApiGuard } from "./public-api.guard.js";
import { PublicApiController, PublicApiKeysController } from "./public-api.controller.js";

@Module({
  imports: [PrismaModule, RunsModule, FlowsModule, RecordsModule],
  controllers: [PublicApiKeysController, PublicApiController],
  providers: [PublicApiService, PublicApiGuard],
  exports: [PublicApiService],
})
export class PublicApiModule {}
