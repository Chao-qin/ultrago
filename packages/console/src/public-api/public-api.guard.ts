import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from "@nestjs/common";
import { PublicApiService } from "./public-api.service.js";

/** Validates `Authorization: Bearer <key>` against the console's API key table. */
@Injectable()
export class PublicApiGuard implements CanActivate {
  constructor(@Inject(PublicApiService) private readonly api: PublicApiService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{ headers?: { authorization?: string } }>();
    const key = await this.api.authenticate(request.headers?.authorization);
    if (!key) {
      throw new UnauthorizedException({
        error: {
          message: "missing or invalid API key — send `Authorization: Bearer bcp_pub_...`",
          type: "authentication_error",
          code: "invalid_api_key",
        },
      });
    }
    return true;
  }
}
