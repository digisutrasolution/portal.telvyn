import {
  ArgumentsHost,
  Catch,
  CanActivate,
  Controller,
  ExceptionFilter,
  ExecutionContext,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { KeyObject } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { PROBLEM_CODE_PATTERN, isPoolExhaustion } from "@/common/problem.filter";
import {
  INTERNAL_ASSERTION_HEADER,
  InternalCallError,
  JtiReplayCache,
  internalBodyLimit,
  verifyCallerAssertion,
  type ServiceName,
} from "./caller-assertion";
import { INTERNAL_ROUTE_PREFIX, type InternalErrorBody } from "./operations";
import { Public } from "@/common/public.decorator";

/**
 * Callee side of the internal protocol (ADR-0025 I3), used by the authn and
 * finance processes:
 *   - `internalRawBody`: collects the exact request bytes (16 KiB cap — 2 MiB for the
 *     two bank-statement operations only, ADR-0028 R3 — before any JSON parsing) —
 *     the caller assertion signs their SHA-256;
 *   - `InternalCallerGuard`: verifies the caller assertion for the route's one
 *     operation (`@InternalOperation`), then parses the body as JSON; the route's
 *     STRICT zod pipe validates it;
 *   - `InternalErrorFilter`: every error is sanitized to `{code}` (plus, for a
 *     business refusal, its already-public title / problem code);
 *   - `InternalHealthController`: `/healthz` (liveness) and `/readyz` (DB ping).
 */
export const INTERNAL_CALLEE = Symbol("INTERNAL_CALLEE");

export interface InternalCalleeOptions {
  /** This service (the `aud` it accepts). */
  service: Exclude<ServiceName, "api">;
  /** Pinned public key of the only permitted caller (the general API). */
  callerPublicKey: KeyObject;
  replay: JtiReplayCache;
}

const OPERATION_KEY = "telvyn:internal-operation";
/** Binds a route to exactly one internal operation. */
export const InternalOperation = (op: string) => SetMetadata(OPERATION_KEY, op);

type RawRequest = Request & { rawBody?: Buffer };

/** Express middleware: buffer the raw body with a hard cap; answers 413 `{code}` itself. */
export function internalRawBody(req: RawRequest, res: Response, next: NextFunction): void {
  if (req.method === "GET" || req.method === "HEAD") {
    req.rawBody = Buffer.alloc(0);
    next();
    return;
  }
  const routePrefix = `/${INTERNAL_ROUTE_PREFIX}/`;
  const max = internalBodyLimit(req.path.startsWith(routePrefix) ? req.path.slice(routePrefix.length) : "");
  const declared = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > max) {
    res.status(413).json({ code: "body_too_large" });
    req.resume();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let done = false;
  req.on("data", (c: Buffer) => {
    if (done) return;
    size += c.length;
    if (size > max) {
      done = true;
      res.status(413).json({ code: "body_too_large" });
      req.resume();
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => {
    if (done) return;
    done = true;
    req.rawBody = Buffer.concat(chunks);
    next();
  });
  req.on("error", () => {
    if (done) return;
    done = true;
    res.status(400).json({ code: "invalid_body" });
  });
}

@Injectable()
export class InternalCallerGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(INTERNAL_CALLEE) private readonly options: InternalCalleeOptions,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const op = this.reflector.get<string | undefined>(OPERATION_KEY, context.getHandler());
    // Fail closed: a route without an operation binding is never callable.
    if (!op) throw new InternalCallError("wrong_operation");
    const req = context.switchToHttp().getRequest<RawRequest>();
    const raw = req.rawBody ?? Buffer.alloc(0);
    verifyCallerAssertion(req.headers[INTERNAL_ASSERTION_HEADER], {
      callerKey: this.options.callerPublicKey,
      expectedIssuer: "api",
      audience: this.options.service,
      operation: op,
      rawBody: raw,
      replay: this.options.replay,
    });
    if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      throw new InternalCallError("invalid_body");
    }
    try {
      req.body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new InternalCallError("invalid_body");
    }
    return true;
  }
}

/** Error filter for the internal surfaces: no stack, no internal detail. */
@Catch()
export class InternalErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger("Internal");

  constructor(private readonly service: string) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: InternalErrorBody = { code: "internal_error" };

    if (exception instanceof InternalCallError) {
      status = exception.status;
      body = { code: exception.code };
      this.logger.warn(`${this.service}: internal call refused (${exception.code})`);
    } else if (exception instanceof ZodError) {
      status = HttpStatus.BAD_REQUEST;
      body = { code: "invalid_body" };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const r = exception.getResponse();
      const title =
        typeof r === "string"
          ? r
          : typeof (r as { message?: unknown }).message === "string"
            ? ((r as { message: string }).message)
            : undefined;
      const problemCode = typeof r === "object" && r !== null ? (r as { code?: unknown }).code : undefined;
      const reason = typeof r === "object" && r !== null ? (r as { reason?: unknown }).reason : undefined;
      body = {
        code: typeof problemCode === "string" && PROBLEM_CODE_PATTERN.test(problemCode) ? problemCode : `http_${status}`,
        ...(title ? { title } : {}),
        ...(typeof problemCode === "string" && PROBLEM_CODE_PATTERN.test(problemCode) ? { problemCode } : {}),
        ...(typeof reason === "string" && PROBLEM_CODE_PATTERN.test(reason) ? { reason } : {}),
      };
    } else if (isPoolExhaustion(exception)) {
      status = HttpStatus.SERVICE_UNAVAILABLE;
      body = { code: "busy" };
      this.logger.warn(`${this.service}: database pool exhausted`);
    } else {
      this.logger.error(`${this.service}: ${exception instanceof Error ? exception.name : "unknown error"}`);
    }
    res.status(status).type("application/json").json(body);
  }
}

/** Readiness probe target: a cheap database round trip. */
export interface ReadinessProbe {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}
export const READINESS_PROBE = Symbol("READINESS_PROBE");

@Controller()
export class InternalHealthController {
  constructor(@Inject(READINESS_PROBE) private readonly db: ReadinessProbe) {}

  @Get("healthz")
  @Public("liveness probe; returns a constant, no data")
  health() {
    return { status: "ok" };
  }

  @Get("readyz")
  @Public("readiness probe; one SELECT 1, returns status only")
  async ready() {
    try {
      await this.db.$queryRaw`SELECT 1`;
      return { status: "ready" };
    } catch {
      throw new HttpException({ message: "not ready", code: "not_ready" }, HttpStatus.SERVICE_UNAVAILABLE);
    }
  }
}
