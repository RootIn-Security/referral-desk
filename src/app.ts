import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import files from "@fastify/static";
import Fastify, { LogController, type RouteOptions } from "fastify";
import type pg from "pg";
import { createVault } from "./crypto.ts";
import { Problem } from "./http.ts";
import { adminRoutes } from "./routes/admin.ts";
import { authRoutes, loadSession } from "./routes/auth.ts";
import { referralRoutes } from "./routes/referrals.ts";

export type Services = { pool: pg.Pool; vault: ReturnType<typeof createVault> };
type Options = {
  pool: pg.Pool; appKey: string; logger?: boolean | object; onRoute?: (route: RouteOptions) => void;
  /** Requests handled at once before the app starts refusing. */
  maxInFlight?: number;
};

const dist = fileURLToPath(new URL("../dist", import.meta.url));

export async function buildApp({ pool, appKey, logger = false, onRoute, maxInFlight = 100 }: Options) {
  const app = Fastify({
    logger,
    // Believe a proxy on a private network about the visitor's address and HTTPS, and nobody else.
    trustProxy: "loopback, uniquelocal",
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 64 * 1024,
    genReqId: () => randomUUID(),
    // Reject unknown fields and wrong types instead of quietly fixing them.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const services: Services = { pool, vault: createVault(appKey) };

  if (onRoute) app.addHook("onRoute", onRoute);
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.decorateRequest("session", null);

  // Busy is not broken: refuse extra work quickly, and keep answering health checks.
  let inFlight = 0;
  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/healthz") return;
    inFlight++;
    reply.raw.once("close", () => inFlight--);
    if (inFlight > maxInFlight) {
      reply.header("retry-after", "2");
      throw new Problem(503, "Referral Desk is busy. Try again in a moment.");
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "content-security-policy":
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-request-id": request.id,
    });
    if (request.protocol === "https") reply.header("strict-transport-security", "max-age=31536000");
    const site = request.headers["sec-fetch-site"];
    if (request.method !== "GET" && request.method !== "HEAD" && site && site !== "same-origin") {
      throw new Problem(403, "This request came from another site.");
    }
  });

  // Every API route needs a complete sign-in unless it says otherwise, so forgetting to say is safe.
  app.addHook("onRequest", async (request) => {
    const { url, config } = request.routeOptions;
    if (!url?.startsWith("/api/") || config.access === "public") return;
    request.session = await loadSession(services, request);
    if (!request.session) throw new Problem(401, "Sign in to continue.");
    if (config.access === "session") return;
    if (request.session.stage !== "ready") throw new Problem(403, "Finish signing in first.");
    if (config.access && !request.session.roles.includes(config.access)) throw new Problem(403, "Your role doesn't allow this.");
  });

  app.addHook("onResponse", async (request, reply) => {
    if (request.routeOptions.url === "/healthz") return;
    request.log.info(
      { method: request.method, route: request.routeOptions.url, status: reply.statusCode, ms: Math.round(reply.elapsedTime), user: request.session?.userId },
      "request",
    );
  });

  app.setErrorHandler((error: Error & { statusCode?: number; code?: string; constraint?: string; validation?: { instancePath: string }[] }, request, reply) => {
    if (error.validation) {
      const field = error.validation[0]?.instancePath.slice(1).replaceAll("_", " ");
      return reply.code(400).send({ error: field ? `Check this field: ${field}.` : "Check the form and try again." });
    }
    const status = error.statusCode ?? 500;
    if (status === 429) return reply.code(429).send({ error: "Too many attempts. Wait a few minutes and try again." });
    if (error instanceof Problem) return reply.code(status).send({ error: error.message });
    if (status < 500) return reply.code(status).send({ error: "Request not accepted." });
    // Database errors can quote the row, so log where it failed and not what it said.
    const at = error.stack?.split("\n").filter((line) => line.trim().startsWith("at ")).slice(0, 8);
    request.log.error({ error: error.name, code: error.code, constraint: error.constraint, at }, "request failed");
    return reply.code(500).send({ error: "Something went wrong. Try again in a few minutes." });
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  await app.register(async (api) => {
    authRoutes(api, services);
    referralRoutes(api, services);
    adminRoutes(api, services);
  }, { prefix: "/api" });

  // The interface. Missing only when the server runs without `npm run build`, as in tests.
  const built = existsSync(dist);
  if (built) {
    await app.register(files, {
      root: dist,
      cacheControl: false,
      setHeaders: (reply, path) => {
        // File names under assets/ change with their content.
        if (/[\\/]assets[\\/]/.test(path)) reply.header("cache-control", "public, max-age=31536000, immutable");
      },
    });
  }
  app.setNotFoundHandler((request, reply) => {
    const page = request.method === "GET" && !/^\/(api|assets)\//.test(request.url);
    return page && built ? reply.sendFile("index.html") : reply.code(404).send({ error: "Not found." });
  });

  return app;
}
