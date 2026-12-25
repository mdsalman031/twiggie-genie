import assert from "node:assert/strict";
import test from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import Fastify from "fastify";
import {
  createApiApp,
  createMcpFetchOptions,
  findBudgetOverages,
  isEvaluationEnvironmentSafe,
  retrySerializableTransaction,
} from "../src/api-app.js";

test("evaluation token creation is limited to non-production loopback databases unless opted in", () => {
  assert.equal(isEvaluationEnvironmentSafe({
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/twiggy",
  }), true);
  assert.equal(isEvaluationEnvironmentSafe({
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/twiggy",
  }), false);
  assert.equal(isEvaluationEnvironmentSafe({
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://user:pass@db.example.com:5432/twiggy",
  }), false);
  assert.equal(isEvaluationEnvironmentSafe({
    NODE_ENV: "development",
    DATABASE_URL: "postgresql://user:pass@db.example.com:5432/twiggy",
    ALLOW_EVAL_TOKEN: "true",
  }), true);
});

test("requires a strictly-greater-than ₹2,000 acknowledgement and reports each exact budget overage", () => {
  assert.deepEqual(findBudgetOverages(2000, null, null), []);
  assert.deepEqual(findBudgetOverages(2001, null, null), [
    { source: "order_threshold", limit: 2000, over_by: 1 },
  ]);
  assert.deepEqual(findBudgetOverages(2500, 2200, 2300), [
    { source: "order_threshold", limit: 2000, over_by: 500 },
    { source: "request_budget", limit: 2200, over_by: 300 },
    { source: "profile_budget", limit: 2300, over_by: 200 },
  ]);
});

test("retries a serializable transaction conflict once before succeeding", async () => {
  let attempts = 0;
  const retries: number[] = [];
  const result = await retrySerializableTransaction(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Prisma.PrismaClientKnownRequestError("write conflict", {
        code: "P2034",
        clientVersion: "test",
      });
    }
    return "committed";
  }, (attempt) => retries.push(attempt));

  assert.equal(result, "committed");
  assert.equal(attempts, 2);
  assert.deepEqual(retries, [1]);
});

test("does not retry non-transaction errors", async () => {
  const failure = new Error("unexpected failure");
  let attempts = 0;

  await assert.rejects(
    retrySerializableTransaction(async () => {
      attempts += 1;
      throw failure;
    }),
    failure,
  );
  assert.equal(attempts, 1);
});

test("stops after two serializable transaction retries", async () => {
  let attempts = 0;
  const conflict = new Prisma.PrismaClientKnownRequestError("write conflict", {
    code: "P2034",
    clientVersion: "test",
  });

  await assert.rejects(
    retrySerializableTransaction(async () => {
      attempts += 1;
      throw conflict;
    }),
    conflict,
  );
  assert.equal(attempts, 3);
});

test("logs safe details for unexpected API errors without exposing database URLs", async () => {
  const logLines: string[] = [];
  const fastify = Fastify({
    logger: {
      stream: { write: (chunk: string) => logLines.push(chunk) },
    },
  });
  const prisma = new PrismaClient();
  const app = createApiApp({ prisma, fastify });
  app.get("/test/unhandled-error", async () => {
    const error = new Error("Unable to connect to postgres://user:password@db.example.test/app");
    Object.assign(error, { code: "P1001" });
    throw error;
  });

  try {
    const response = await app.inject({ method: "GET", url: "/test/unhandled-error" });
    assert.equal(response.statusCode, 500);
    assert.equal(response.json().error.code, "INTERNAL_ERROR");
    const logs = logLines.join("");
    assert.match(logs, /Unhandled API request error/);
    assert.match(logs, /P1001/);
    assert.match(logs, /REDACTED_DATABASE_URL/);
    assert.doesNotMatch(logs, /user:password@db\.example\.test/);
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
});

test("health endpoint reports readiness without a database query", async () => {
  const prisma = new PrismaClient();
  const app = createApiApp({ prisma });
  try {
    const response = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true });
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
});

test("protected profile route rejects missing credentials in the standard error format", async () => {
  const prisma = new PrismaClient();
  const app = createApiApp({ prisma });
  try {
    const response = await app.inject({ method: "GET", url: "/api/profile" });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json().error.code, "UNAUTHORIZED");
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
});

test("MCP GET requests are rejected immediately instead of opening a long-lived stream", async () => {
  const prisma = new PrismaClient();
  const app = createApiApp({ prisma });
  try {
    const response = await app.inject({ method: "GET", url: "/mcp" });
    assert.equal(response.statusCode, 405);
    assert.equal(response.headers.allow, "POST, DELETE");
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
});

test("CORS preflight allows profile updates from the web app", async () => {
  const previousOrigin = process.env.WEB_ORIGIN;
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.WEB_ORIGIN = "https://app.example.test";
  process.env.NODE_ENV = "development";
  const prisma = new PrismaClient();
  const app = createApiApp({ prisma });
  try {
    const response = await app.inject({
      method: "OPTIONS",
      url: "/api/profile",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "PATCH",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    assert.equal(response.statusCode, 204);
    assert.equal(response.headers["access-control-allow-origin"], "http://localhost:5173");
    assert.match(response.headers["access-control-allow-methods"] ?? "", /PATCH/);
    const configuredResponse = await app.inject({
      method: "OPTIONS",
      url: "/api/chat",
      headers: {
        origin: "https://app.example.test",
        "access-control-request-method": "POST",
      },
    });
    assert.equal(configuredResponse.statusCode, 204);
    assert.equal(configuredResponse.headers["access-control-allow-origin"], "https://app.example.test");
  } finally {
    await app.close();
    await prisma.$disconnect();
    if (previousOrigin === undefined) delete process.env.WEB_ORIGIN;
    else process.env.WEB_ORIGIN = previousOrigin;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("MCP HTTP dispatch sets content type for commerce mutations", () => {
  const options = createMcpFetchOptions(
    "POST",
    { dish_id: "D0001", quantity: 2 },
    "test-token",
  );
  assert.equal(options.headers["content-type"], "application/json");
  assert.equal(options.headers.authorization, "Bearer test-token");
  assert.equal(options.body, JSON.stringify({ dish_id: "D0001", quantity: 2 }));
});

test("evaluation token endpoint rejects invalid diets before touching the database", async () => {
  const prisma = new PrismaClient();
  const app = createApiApp({ prisma });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/eval/token",
      payload: { diet: "strict_vegan" },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, "INVALID_INPUT");
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
});
