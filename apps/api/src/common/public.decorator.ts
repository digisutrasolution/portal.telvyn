import { SetMetadata } from "@nestjs/common";

export const PUBLIC_ROUTE_KEY = "telvyn:public-route";

/**
 * Explicitly marks a route (or controller) as reachable WITHOUT authentication. A public
 * route is never inferred from missing metadata: ExplicitAccessGuard refuses any route that
 * has neither this marker nor an authentication/authorization guard, and the route-coverage
 * test requires every unguarded route to carry it and every marked route to be in the frozen
 * public allowlist. The reason is mandatory and states what protects the route instead
 * (rate limits, single-use token, credential checked in the handler, …).
 */
export const Public = (reason: string) => {
  if (reason.trim().length < 10) throw new Error("Public requires a substantive reason");
  return SetMetadata(PUBLIC_ROUTE_KEY, reason);
};
