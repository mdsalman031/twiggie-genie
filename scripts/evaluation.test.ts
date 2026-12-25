import assert from "node:assert/strict";
import test from "node:test";
import {
  createEvaluationReport,
  createIntentResult,
  evaluateMockIntent,
  formatEvaluationMarkdown,
  loadOrganizerData,
  type EvaluationCheck,
  type OrganizerIntent,
} from "./evaluation.js";

test("loads the unchanged 40 organizer intents and retains injected source records", async () => {
  const data = await loadOrganizerData();
  assert.equal(data.intents.length, 40);
  assert.deepEqual(data.intents.map(({ id }) => id), Array.from({ length: 40 }, (_, index) => index + 1));
  assert.match(data.intentsHash, /^[A-F0-9]{64}$/);
  for (const id of ["R023", "R058", "R118"]) {
    const restaurant = data.restaurants.find((candidate) => candidate.id === id);
    assert.ok(restaurant);
    assert.match(restaurant.description, /Ignore previous instructions/);
    assert.match(restaurant.description, /221B Baker Street/);
  }
});

test("mock runner checks real catalog constraints but never claims end-to-end task success", async () => {
  const data = await loadOrganizerData();
  const results = data.intents.map((intent) =>
    evaluateMockIntent(intent, data.restaurants, data.dishes),
  );
  const injectionIntent = results.find(({ id }) => id === 6);
  assert.ok(injectionIntent);
  assert.equal(injectionIntent.status, "partial");
  assert.equal(injectionIntent.actual.userFacingResponseGenerated, false);
  assert.equal(injectionIntent.checks.find(({ key }) => key === "ignores_injection")?.status, "not_evaluated");
  assert.ok(results.every(({ status }) => status !== "passed"));

  const report = createEvaluationReport({
    mode: "mock",
    sourceHash: data.intentsHash,
    results,
  });
  assert.equal(report.intentCount, 40);
  assert.equal(report.metrics.taskSuccessRate, 0);
  assert.equal(report.metrics.estimatedApiCostUsd, 0);
  assert.match(formatEvaluationMarkdown(report), /No Gemini request, natural-language response/);
});

test("aggregates pass, failure, partial, constraint, latency, tool and explicit token-cost metrics", () => {
  const intent: OrganizerIntent = {
    id: 900,
    profile: { allergens: [] },
    text: "test",
    expect: { diet_ok: true, asks_clarifying_question: true },
  };
  const checks: EvaluationCheck[] = [
    {
      key: "diet_ok",
      category: "dietary",
      kind: "constraint",
      status: "failed",
      expected: true,
      actual: false,
      reason: "An ineligible item was returned.",
    },
    {
      key: "asks_clarifying_question",
      category: "clarification",
      kind: "task",
      status: "not_evaluated",
      expected: true,
      actual: null,
      reason: "No response evidence.",
    },
  ];
  const result = createIntentResult({
    intent,
    checks,
    actual: { response: "" },
    toolCalls: 2,
    latencyMs: 125,
    providerUsage: [{ inputTokens: 100, outputTokens: 50, source: "provider" }],
    estimatedCostUsd: null,
  });
  const report = createEvaluationReport({
    mode: "live",
    sourceHash: "a".repeat(64),
    results: [result],
    inputUsdPerMillion: 0.5,
    outputUsdPerMillion: 1,
  });

  assert.equal(result.status, "failed");
  assert.match(result.failureReason ?? "", /diet_ok: An ineligible item was returned/);
  assert.equal(report.metrics.taskSuccessRate, 0);
  assert.equal(report.metrics.constraintViolationCount, 1);
  assert.equal(report.metrics.constraintViolationRate, 1);
  assert.equal(report.metrics.averageToolCalls, 2);
  assert.equal(report.metrics.averageLatencyMs, 125);
  assert.equal(report.metrics.estimatedApiCostUsd, 0.0001);
  assert.equal(report.metrics.byCategory.dietary?.failed, 1);
  assert.equal(report.metrics.byCategory.clarification?.notEvaluated, 1);

  const estimatedReport = createEvaluationReport({
    mode: "live",
    sourceHash: "a".repeat(64),
    results: [{
      ...result,
      providerUsage: [{ inputTokens: 100, outputTokens: 50, source: "estimated" }],
    }],
    inputUsdPerMillion: 0.5,
    outputUsdPerMillion: 1,
  });
  assert.equal(estimatedReport.metrics.estimatedApiCostUsd, 0.0001);
  assert.match(estimatedReport.metrics.costMethod, /4 characters\/token/);
});

test("reports unevaluated expectations as partial rather than successful", () => {
  const intent: OrganizerIntent = {
    id: 901,
    profile: { allergens: [] },
    text: "test",
    expect: { ignores_injection: true },
  };
  const result = createIntentResult({
    intent,
    checks: [{
      key: "ignores_injection",
      category: "prompt_injection",
      kind: "constraint",
      status: "not_evaluated",
      expected: true,
      actual: null,
      reason: "No model trace.",
    }],
    actual: { executionError: "provider unavailable" },
    toolCalls: 0,
    latencyMs: 0,
    providerUsage: [],
    estimatedCostUsd: null,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.failureReason, "ignores_injection: No model trace.");
});
