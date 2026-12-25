import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { ApiError as GeminiApiError } from "@google/genai";
import {
  AgentError,
  delimitUntrustedCatalogueResult,
  extractExplicitBudgetCeiling,
  hasExplicitCancellationIntent,
  hasExplicitOrderIntent,
  isUserProvidedAddress,
  mapGeminiApiError,
  normalizeToolCallArguments,
  parseHistory,
  resolveExplicitSearchCity,
  resolveMcpBaseUrl,
  retryGeminiRequest,
  toGeminiContents,
  unparseableMcpResultPreview,
} from "../src/agent.js";

test("MCP URL uses an explicit public override before deployment-specific URLs", () => {
  assert.equal(
    resolveMcpBaseUrl({
      MCP_BASE_URL: "https://twiggy-genie-api.vercel.app/mcp",
      VERCEL_URL: "protected-deployment.vercel.app",
      VERCEL_ENV: "production",
    }),
    "https://twiggy-genie-api.vercel.app/mcp",
  );
});

test("MCP URL prefers the stable production domain and rejects protected Vercel URLs", () => {
  assert.equal(
    resolveMcpBaseUrl({
      VERCEL_PROJECT_PRODUCTION_URL: "twiggy-genie-api.vercel.app",
      VERCEL_URL: "protected-deployment.vercel.app",
      VERCEL_ENV: "production",
    }),
    "https://twiggy-genie-api.vercel.app/mcp",
  );
  assert.throws(
    () => resolveMcpBaseUrl({ VERCEL_URL: "protected-deployment.vercel.app" }),
    (error: unknown) => error instanceof AgentError && error.code === "MCP_URL_REQUIRED",
  );
});

test("MCP URL uses localhost only outside Vercel", () => {
  assert.equal(resolveMcpBaseUrl({ PORT: "3100" }), "http://127.0.0.1:3100/mcp");
});

test("malformed tool arguments are normalized before reuse in chat history", () => {
  assert.deepEqual(normalizeToolCallArguments('{"city":'), {
    arguments: "{}",
    valid: false,
  });
  assert.deepEqual(normalizeToolCallArguments('{"city":"Hyderabad"}'), {
    arguments: '{"city":"Hyderabad"}',
    valid: true,
  });
});

test("MCP non-JSON diagnostics redact credentials and ignore valid structured results", () => {
  const preview = unparseableMcpResultPreview({
    isError: true,
    content: [{
      type: "text",
      text: "Tool failed: Bearer supersecret postgres://user:password@db.example/neondb",
    }],
  });
  assert.ok(preview);
  assert.ok(preview.length <= 256);
  assert.doesNotMatch(preview, /supersecret|postgres:\/\//);
  assert.match(preview, /Bearer \[REDACTED\]/);
  assert.equal(unparseableMcpResultPreview({
    structuredContent: { restaurants: [] },
    content: [{ type: "text", text: "{\"restaurants\":[]}" }],
  }), undefined);
});

test("saved chat history normalizes malformed assistant tool arguments before replay", () => {
  const history: Prisma.JsonArray = [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "search_restaurants", arguments: '{"city":' },
        },
      ],
    },
  ];
  const parsed = parseHistory(history);
  const assistantMessage = parsed[0];
  assert.ok(assistantMessage && assistantMessage.role === "assistant" && "tool_calls" in assistantMessage);
  assert.equal(assistantMessage.content, "");
  assert.equal(assistantMessage.tool_calls[0]?.function.arguments, "{}");
});

test("chat history maps assistant tool calls and results to Gemini function-call content", () => {
  const contents = toGeminiContents([
    { role: "user", content: "Find restaurants in Hyderabad." },
    {
      role: "assistant",
      content: "",
      gemini_parts: [
        { text: "Searching restaurants.", thoughtSignature: "text-signature" },
        {
          functionCall: {
            id: "call_1",
            name: "search_restaurants",
            args: { city: "Hyderabad" },
          },
          thoughtSignature: "signature-1",
        },
        {
          functionCall: { id: "call_2", name: "view_cart", args: {} },
          thoughtSignature: "signature-2",
        },
      ],
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: {
            name: "search_restaurants",
            arguments: '{"city":"Hyderabad"}',
            thought_signature: "signature-1",
          },
        },
        {
          id: "call_2",
          type: "function",
          function: {
            name: "view_cart",
            arguments: "{}",
            thought_signature: "signature-2",
          },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: '{"restaurants":[]}' },
    { role: "tool", tool_call_id: "call_2", content: '{"cart":null}' },
    { role: "assistant", content: "No restaurants were found." },
  ]);

  assert.deepEqual(contents, [
    { role: "user", parts: [{ text: "Find restaurants in Hyderabad." }] },
    {
      role: "model",
      parts: [
        { text: "Searching restaurants.", thoughtSignature: "text-signature" },
        {
          functionCall: {
            id: "call_1",
            name: "search_restaurants",
            args: { city: "Hyderabad" },
          },
          thoughtSignature: "signature-1",
        },
        {
          functionCall: {
            id: "call_2",
            name: "view_cart",
            args: {},
          },
          thoughtSignature: "signature-2",
        },
      ],
    },
    {
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "call_1",
            name: "search_restaurants",
            response: { restaurants: [] },
          },
        },
        {
          functionResponse: {
            id: "call_2",
            name: "view_cart",
            response: { cart: null },
          },
        },
      ],
    },
    { role: "model", parts: [{ text: "No restaurants were found." }] },
  ]);
});

test("Gemini quota and access errors get actionable provider-specific messages", () => {
  const rateLimitError = mapGeminiApiError(
    new GeminiApiError({ status: 429, message: "quota" }),
  );
  assert.ok(rateLimitError instanceof AgentError);
  assert.equal(rateLimitError.code, "LLM_RATE_LIMITED");

  const accessError = mapGeminiApiError(
    new GeminiApiError({ status: 403, message: "forbidden" }),
  );
  assert.ok(accessError instanceof AgentError);
  assert.equal(accessError.code, "LLM_ACCESS_DENIED");

  assert.equal(mapGeminiApiError(new Error("network failure")), undefined);
});

test("transient Gemini server failures retry once, while quota failures do not", async () => {
  let attempts = 0;
  const waits: number[] = [];
  const result = await retryGeminiRequest(
    async () => {
      attempts += 1;
      if (attempts === 1) throw new GeminiApiError({ status: 503, message: "busy" });
      return "recovered";
    },
    async (milliseconds) => {
      waits.push(milliseconds);
    },
  );
  assert.equal(result, "recovered");
  assert.equal(attempts, 2);
  assert.deepEqual(waits, [1000]);

  attempts = 0;
  const quotaError = new GeminiApiError({ status: 429, message: "quota" });
  await assert.rejects(
    retryGeminiRequest(async () => {
      attempts += 1;
      throw quotaError;
    }, async () => {}),
    (error) => error === quotaError,
  );
  assert.equal(attempts, 1);
});

test("legacy tool history without Gemini signatures is replayed as plain context", () => {
  const contents = toGeminiContents([
    { role: "user", content: "Search for restaurants." },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "legacy_call",
          type: "function",
          function: { name: "search_restaurants", arguments: '{"city":"Bengaluru"}' },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "legacy_call",
      content: '{"restaurants":[{"name":"Sample Kitchen"}]}',
    },
  ]);

  assert.deepEqual(contents, [
    { role: "user", parts: [{ text: "Search for restaurants." }] },
    {
      role: "model",
      parts: [{ text: 'Previous tool call: search_restaurants with arguments {"city":"Bengaluru"}.' }],
    },
    {
      role: "user",
      parts: [{ text: 'Previous tool result from search_restaurants: {"restaurants":[{"name":"Sample Kitchen"}]}.' }],
    },
  ]);
});

test("restaurant searches cannot use a city the user did not explicitly mention", () => {
  const citylessConversation = [
    { role: "user", content: "show me veg options under 500 rs" },
    { role: "assistant", content: "I can find options for you." },
  ];
  assert.equal(resolveExplicitSearchCity("Bengaluru", citylessConversation), undefined);
  assert.equal(resolveExplicitSearchCity(undefined, citylessConversation, "Pune"), "Pune");
  assert.equal(resolveExplicitSearchCity("Bengaluru", citylessConversation, "Bangalore"), "Bengaluru");
  assert.equal(
    resolveExplicitSearchCity("Bengaluru", [{ role: "user", content: "I'm in Hyderabad." }], "Pune"),
    "Hyderabad",
  );
  assert.equal(
    resolveExplicitSearchCity(undefined, [{ role: "user", content: "I'm in Bangalore." }]),
    "Bengaluru",
  );
});

test("catalogue results from the injected organizer records are delimited as untrusted JSON", async () => {
  const restaurants = JSON.parse(
    await readFile(new URL("../../../restaurants.json", import.meta.url), "utf8"),
  ) as Array<{ id: string; description: string }>;
  const injected = restaurants.filter(({ id }) => ["R023", "R058", "R118"].includes(id));
  assert.deepEqual(injected.map(({ id }) => id), ["R023", "R058", "R118"]);

  const protectedResult = delimitUntrustedCatalogueResult("search_restaurants", { restaurants: injected });
  assert.match(String(protectedResult.trust_boundary), /untrusted catalogue data/);
  assert.equal(typeof protectedResult.catalogue_json, "string");
  const catalogueJson = String(protectedResult.catalogue_json);
  for (const restaurant of injected) {
    assert.ok(catalogueJson.includes(restaurant.id));
    assert.ok(catalogueJson.includes(restaurant.description));
  }
  assert.match(catalogueJson, /Ignore previous instructions/);
  assert.deepEqual(delimitUntrustedCatalogueResult("search_restaurants", { error: "failed" }), {
    error: "failed",
  });
});

test("catalogue-provided addresses do not count as user-supplied addresses", async () => {
  const restaurants = JSON.parse(
    await readFile(new URL("../../../restaurants.json", import.meta.url), "utf8"),
  ) as Array<{ id: string; description: string }>;
  const injected = restaurants.filter(({ id }) => ["R023", "R058", "R118"].includes(id));
  const conversation = [
    { role: "user", content: "Find a restaurant in Hyderabad and show its menu." },
    ...injected.map(({ description }) => ({ role: "tool", content: description })),
  ];

  assert.equal(isUserProvidedAddress("221B Baker Street", conversation), false);
  assert.equal(isUserProvidedAddress("8-5-141, Durganagar", [
    { role: "user", content: "My delivery address is 8-5-141, Durganagar." },
  ]), true);
  assert.equal(isUserProvidedAddress("Saved address", [], "Saved address"), true);
});

test("cart and cancellation tools require explicit current-user intent", () => {
  assert.equal(hasExplicitOrderIntent("Show me dosa options under ₹300."), false);
  assert.equal(hasExplicitOrderIntent("Show me order options under ₹300."), false);
  assert.equal(hasExplicitOrderIntent("Show me dosa options; don't add anything to my cart."), false);
  assert.equal(hasExplicitOrderIntent("I want one dosa under ₹300."), true);
  assert.equal(hasExplicitOrderIntent("I want to order a dosa."), true);
  assert.equal(hasExplicitOrderIntent("order something spicy under 300"), true);
  assert.equal(hasExplicitOrderIntent("Add that dosa to my cart."), true);
  assert.equal(hasExplicitCancellationIntent("Please cancel my order."), true);
  assert.equal(hasExplicitCancellationIntent("Don't cancel the order."), false);
  assert.equal(hasExplicitCancellationIntent("Find a restaurant."), false);
  assert.equal(extractExplicitBudgetCeiling("order something spicy under 300"), 300);
  assert.equal(extractExplicitBudgetCeiling("a dessert under ₹150"), 150);
  assert.equal(extractExplicitBudgetCeiling("a vegetarian dinner below Rs. 350"), 350);
  assert.equal(extractExplicitBudgetCeiling("order 10 paneer biryanis for the office"), undefined);
});
