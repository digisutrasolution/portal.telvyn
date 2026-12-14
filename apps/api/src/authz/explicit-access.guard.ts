import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { PUBLIC_ROUTE_KEY } from "@/common/public.decorator";

/**
 * Global, fail-closed access declaration check (WS-E, F-01 review). Registered as an
 * APP_GUARD, so it runs before every route's own guards. A route passes only if it either
 * carries @Public(reason) or declares at least one guard (JwtAuthGuard, InternalCallerGuard,
 * …) on its handler or controller — those guards then do the actual authentication and
 * authorization. A handler with neither (a forgotten @UseGuards) is refused with 403
 * instead of being silently reachable by anyone.
 *
 * A route that is BOTH @Public and guarded is a contradiction and is refused too: the
 * marker must mean "no authentication", never be decoration on an authenticated route.
 */
@Injectable()
export class ExplicitAccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<string | undefined>(PUBLIC_ROUTE_KEY, targets) !== undefined;
    const guarded = targets.some((t) => ((Reflect.getMetadata(GUARDS_METADATA, t) as unknown[] | undefined) ?? []).length > 0);
    if (isPublic && guarded) throw new ForbiddenException("Route is both public and guarded");
    if (isPublic || guarded) return true;
    throw new ForbiddenException("Route declares no access policy");
  }
}
