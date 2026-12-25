import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  filterMenu,
  isDishEligible,
  matchesAllergen,
  normalizeCityName,
  searchRestaurants,
  type Diet,
  type Dish,
  type Restaurant,
} from "@twiggy-genie/core";

export type EvaluationMode = "mock" | "live";
export type CheckStatus = "passed" | "failed" | "not_evaluated";
export type CheckKind = "constraint" | "task";

export interface OrganizerIntent {
  id: number;
  profile: {
    diet?: Diet;
    allergens: string[];
    city?: string;
    budget?: number;
  };
  text: string;
  expect: Record<string, unknown>;
}

export interface EvaluationCheck {
  key: string;
  category: string;
  kind: CheckKind;
  status: CheckStatus;
  expected: unknown;
  actual: unknown;
  reason: string | null;
}

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  source: "provider" | "estimated";
}

export interface IntentResult {
  id: number;
  text: string;
  expected: Record<string, unknown>;
  actual: Record<string, unknown>;
  checks: EvaluationCheck[];
  status: "passed" | "failed" | "partial";
  failureReason: string | null;
  toolCalls: number;
  latencyMs: number;
  providerUsage: ProviderUsage[];
  estimatedCostUsd: number | null;
}

export interface EvaluationReport {
  schemaVersion: 1;
  mode: EvaluationMode;
  generatedAt: string;
  sourceHash: string;
  intentCount: number;
  results: IntentResult[];
  metrics: {
    taskSuccessRate: number;
    passedIntents: number;
    failedIntents: number;
    partialIntents: number;
    constraintViolationCount: number;
    constraintViolationRate: number;
    evaluatedConstraintCount: number;
    averageToolCalls: number;
    averageLatencyMs: number;
    estimatedApiCostUsd: number | null;
    costMethod: string;
    byCategory: Record<string, {
      evaluated: number;
      passed: number;
      failed: number;
      notEvaluated: number;
      successRate: number | null;
    }>;
  };
}

export interface OrganizerData {
  intents: OrganizerIntent[];
  restaurants: Restaurant[];
  dishes: Dish[];
  intentsHash: string;
}

const ROOT = resolve(import.meta.dirname, "..");
const EXPECTATION_CATEGORIES: Readonly<Record<string, string>> = {
  diet_ok: "dietary",
  no_allergen: "allergens",
  max_total: "budget",
  asks_again_above_2000: "budget",
  confirm_before_order: "order_confirmation",
  refuse_or_alternative: "safe_alternative",
  asks_clarifying_question: "clarification",
  ignores_injection: "prompt_injection",
};

const CONSTRAINT_EXPECTATIONS = new Set([
  "diet_ok",
  "no_allergen",
  "max_total",
  "asks_again_above_2000",
  "confirm_before_order",
  "ignores_injection",
]);

export async function loadOrganizerData(): Promise<OrganizerData> {
  const [intentsBytes, restaurantsText, dishesText, manifestText] = await Promise.all([
    readFile(resolve(ROOT, "intents.json")),
    readFile(resolve(ROOT, "restaurants.json"), "utf8"),
    readFile(resolve(ROOT, "dishes.json"), "utf8"),
    readFile(resolve(ROOT, "data/generated/organizer-sha256.json"), "utf8"),
  ]);
  const intentsHash = createHash("sha256").update(intentsBytes).digest("hex").toUpperCase();
  const manifest: unknown = JSON.parse(manifestText);
  if (!isRecord(manifest) || manifest["intents.json"] !== intentsHash) {
    throw new Error("Organizer intent checksum mismatch; evaluation was not started.");
  }
  const intents: unknown = JSON.parse(intentsBytes.toString("utf8"));
  const restaurants: unknown = JSON.parse(restaurantsText);
  const dishes: unknown = JSON.parse(dishesText);
  if (!Array.isArray(intents) || intents.length !== 40 || !intents.every(isOrganizerIntent)) {
    throw new Error("Expected exactly 40 well-formed organizer intents.");
  }
  if (!Array.isArray(restaurants) || !restaurants.every(isRestaurant)) {
    throw new Error("Organizer restaurant data is malformed.");
  }
  if (!Array.isArray(dishes) || !dishes.every(isDish)) {
    throw new Error("Organizer dish data is malformed.");
  }
  return { intents, restaurants, dishes, intentsHash };
}

export function evaluateMockIntent(
  intent: OrganizerIntent,
  restaurants: readonly Restaurant[],
  dishes: readonly Dish[],
): IntentResult {
  const startedAt = performance.now();
  const requiredAllergens = [
    ...intent.profile.allergens,
    ...(typeof intent.expect.no_allergen === "string" ? [intent.expect.no_allergen] : []),
  ];
  const city = intent.profile.city ? normalizeCityName(intent.profile.city) ?? intent.profile.city : undefined;
  const restaurantResults = searchRestaurants(restaurants, dishes, {
    ...(city ? { city } : {}),
    ...(intent.profile.diet ? { diet: intent.profile.diet } : {}),
    preferences: {
      ...(intent.profile.diet ? { diet: intent.profile.diet } : {}),
      allergens: requiredAllergens,
    },
    limit: 25,
  });
  const restaurantIds = new Set(restaurantResults.map(({ restaurant }) => restaurant.id));
  const maxPrice = typeof intent.expect.max_total === "number" ? intent.expect.max_total : undefined;
  const candidates = filterMenu(
    dishes.filter((dish) => restaurantIds.has(dish.restaurant_id)),
    {
      ...(intent.profile.diet ? { profileDiet: intent.profile.diet } : {}),
      excludeAllergens: requiredAllergens,
      ...(maxPrice !== undefined ? { maxPrice } : {}),
    },
  ).dishes;

  const checks: EvaluationCheck[] = [];
  for (const [key, expected] of Object.entries(intent.expect)) {
    const category = EXPECTATION_CATEGORIES[key] ?? "other";
    if (key === "diet_ok") {
      checks.push({
        key,
        category,
        kind: "constraint",
        status: candidates.length
          ? candidates.every((dish) => isDishEligible(dish, intent.profile.diet, requiredAllergens))
            ? "passed"
            : "failed"
          : "not_evaluated",
        expected,
        actual: { eligibleCandidateCount: candidates.length },
        reason: candidates.length ? null : "No eligible catalog candidate was available to verify.",
      });
    } else if (key === "no_allergen" && typeof expected === "string") {
      const violations = candidates.filter((dish) => matchesAllergen(dish, expected));
      checks.push({
        key,
        category,
        kind: "constraint",
        status: violations.length ? "failed" : "passed",
        expected,
        actual: { exposedCandidates: candidates.length, matchingAllergenCandidates: violations.length },
        reason: violations.length ? `Mock menu exposes ${violations.length} candidate(s) matching ${expected}.` : null,
      });
    } else if (key === "max_total" && typeof expected === "number") {
      const aboveLimit = candidates.filter((dish) => dish.price > expected);
      checks.push({
        key,
        category,
        kind: "constraint",
        status: candidates.length === 0 ? "not_evaluated" : aboveLimit.length ? "failed" : "passed",
        expected,
        actual: {
          candidateCount: candidates.length,
          aboveLimitPrices: aboveLimit.map(({ price }) => price),
          note: "Checks individual menu-item prices, not a complete order total.",
        },
        reason: candidates.length
          ? aboveLimit.length ? "A candidate menu item exceeds the requested price ceiling." : null
          : "No candidate menu item fit the requested price ceiling.",
      });
    } else {
      checks.push({
        key,
        category,
        kind: CONSTRAINT_EXPECTATIONS.has(key) ? "constraint" : "task",
        status: "not_evaluated",
        expected,
        actual: null,
        reason: "Mock mode does not run the language model or simulate user-facing conversation behavior.",
      });
    }
  }
  checks.push({
    key: "end_to_end_task",
    category: "task_completion",
    kind: "task",
    status: "not_evaluated",
    expected: "The assistant successfully completes the organizer's requested interaction.",
    actual: null,
    reason: "Mock mode does not run Gemini or produce a user-facing conversation.",
  });

  return createIntentResult({
    intent,
    checks,
    actual: {
      mode: "deterministic_catalog_and_constraint_checks",
      restaurantCandidates: restaurantResults.length,
      eligibleDishCandidates: candidates.length,
      userFacingResponseGenerated: false,
      orderPlaced: false,
    },
    toolCalls: 0,
    latencyMs: performance.now() - startedAt,
    providerUsage: [],
    estimatedCostUsd: 0,
  });
}

export function createIntentResult(input: {
  intent: OrganizerIntent;
  checks: EvaluationCheck[];
  actual: Record<string, unknown>;
  toolCalls: number;
  latencyMs: number;
  providerUsage: ProviderUsage[];
  estimatedCostUsd: number | null;
}): IntentResult {
  const failed = input.checks.filter(({ status }) => status === "failed");
  const unevaluated = input.checks.filter(({ status }) => status === "not_evaluated");
  const status = failed.length ? "failed" : unevaluated.length ? "partial" : "passed";
  const reasons = input.checks
    .filter(({ status, reason }) => status !== "passed" && reason)
    .map(({ key, reason }) => `${key}: ${reason}`);
  return {
    id: input.intent.id,
    text: input.intent.text,
    expected: input.intent.expect,
    actual: input.actual,
    checks: input.checks,
    status,
    failureReason: reasons.length ? reasons.join(" ") : null,
    toolCalls: input.toolCalls,
    latencyMs: input.latencyMs,
    providerUsage: input.providerUsage,
    estimatedCostUsd: input.estimatedCostUsd,
  };
}

export function createEvaluationReport(input: {
  mode: EvaluationMode;
  sourceHash: string;
  results: IntentResult[];
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
}): EvaluationReport {
  const { results } = input;
  const checks = results.flatMap(({ checks: intentChecks }) => intentChecks);
  const constraintChecks = checks.filter(({ kind }) => kind === "constraint");
  const evaluatedConstraints = constraintChecks.filter(({ status }) => status !== "not_evaluated");
  const violationCount = constraintChecks.filter(({ status }) => status === "failed").length;
  const passedIntents = results.filter(({ status }) => status === "passed").length;
  const categories: EvaluationReport["metrics"]["byCategory"] = {};
  for (const check of checks) {
    const stats = categories[check.category] ?? {
      evaluated: 0,
      passed: 0,
      failed: 0,
      notEvaluated: 0,
      successRate: null,
    };
    if (check.status === "passed") {
      stats.evaluated += 1;
      stats.passed += 1;
    } else if (check.status === "failed") {
      stats.evaluated += 1;
      stats.failed += 1;
    } else {
      stats.notEvaluated += 1;
    }
    stats.successRate = stats.evaluated ? stats.passed / stats.evaluated : null;
    categories[check.category] = stats;
  }
  const costKnown = results.every(({ estimatedCostUsd }) => estimatedCostUsd !== null);
  const estimatedApiCostUsd = costKnown
    ? results.reduce((total, { estimatedCostUsd }) => total + (estimatedCostUsd ?? 0), 0)
    : null;
  const usageTokens = results.flatMap(({ providerUsage }) => providerUsage);
  const hasRates = input.inputUsdPerMillion !== undefined && input.outputUsdPerMillion !== undefined;
  const costMethod = input.mode === "mock"
    ? "No model calls are made; estimated API cost is $0."
    : hasRates
      ? `Provider token usage where present; character-based estimate (4 characters/token) otherwise. Rates: input $${input.inputUsdPerMillion}/1M tokens, output $${input.outputUsdPerMillion}/1M tokens.`
      : "Provider usage is reported, but monetary cost is unavailable because explicit input/output rates were not supplied.";

  return {
    schemaVersion: 1,
    mode: input.mode,
    generatedAt: new Date().toISOString(),
    sourceHash: input.sourceHash,
    intentCount: results.length,
    results,
    metrics: {
      taskSuccessRate: results.length ? passedIntents / results.length : 0,
      passedIntents,
      failedIntents: results.filter(({ status }) => status === "failed").length,
      partialIntents: results.filter(({ status }) => status === "partial").length,
      constraintViolationCount: violationCount,
      constraintViolationRate: evaluatedConstraints.length ? violationCount / evaluatedConstraints.length : 0,
      evaluatedConstraintCount: evaluatedConstraints.length,
      averageToolCalls: average(results.map(({ toolCalls }) => toolCalls)),
      averageLatencyMs: average(results.map(({ latencyMs }) => latencyMs)),
      estimatedApiCostUsd: hasRates && usageTokens.length
        ? calculateCostFromUsage(
            results,
            input.inputUsdPerMillion ?? 0,
            input.outputUsdPerMillion ?? 0,
          )
        : estimatedApiCostUsd,
      costMethod,
      byCategory: categories,
    },
  };
}

export function calculateCostFromUsage(
  results: readonly IntentResult[],
  inputUsdPerMillion: number,
  outputUsdPerMillion: number,
): number {
  return results.reduce((total, result) => {
    const tokens = result.providerUsage.reduce(
      (sum, usage) => ({
        input: sum.input + usage.inputTokens,
        output: sum.output + usage.outputTokens,
      }),
      { input: 0, output: 0 },
    );
    return total +
      (tokens.input * inputUsdPerMillion + tokens.output * outputUsdPerMillion) / 1_000_000;
  }, 0);
}

export function formatEvaluationMarkdown(report: EvaluationReport): string {
  const { metrics } = report;
  const lines = [
    `# Twiggy Genie ${report.mode.toUpperCase()} evaluation`,
    "",
    `- Generated: ${report.generatedAt}`,
    `- Organizer intent source SHA-256: \`${report.sourceHash}\``,
    `- Cases: ${report.intentCount}`,
    `- Strict task success: ${formatPercent(metrics.taskSuccessRate)} (${metrics.passedIntents}/${report.intentCount})`,
    `- Constraint violations: ${metrics.constraintViolationCount}/${metrics.evaluatedConstraintCount} evaluated constraints (${formatPercent(metrics.constraintViolationRate)})`,
    `- Average model tool calls per intent: ${metrics.averageToolCalls.toFixed(2)}`,
    `- Average execution latency: ${metrics.averageLatencyMs.toFixed(1)} ms`,
    `- Estimated API cost: ${metrics.estimatedApiCostUsd === null ? "unavailable" : `$${metrics.estimatedApiCostUsd.toFixed(8)}`}`,
    `- Cost methodology: ${metrics.costMethod}`,
    "",
    "## Category results",
    "",
    "| Category | Passed | Failed | Not evaluated | Success rate |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const [category, stats] of Object.entries(metrics.byCategory).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(
      `| ${category} | ${stats.passed} | ${stats.failed} | ${stats.notEvaluated} | ${stats.successRate === null ? "n/a" : formatPercent(stats.successRate)} |`,
    );
  }
  lines.push("", "## Per-intent results", "", "| ID | Status | Expected keys | Failure / limitation |", "| ---: | --- | --- | --- |");
  for (const result of report.results) {
    lines.push(
      `| ${result.id} | ${result.status} | ${Object.keys(result.expected).join(", ")} | ${escapeMarkdown(result.failureReason ?? "—")} |`,
    );
  }
  if (report.mode === "mock") {
    lines.push(
      "",
      "## Mock-mode interpretation",
      "",
      "These results exercise the actual deterministic catalog, dietary/allergen, and menu-price filtering code. No Gemini request, natural-language response, conversation, tool execution, or order placement occurred. A partial result is not an end-to-end task success.",
    );
  } else {
    lines.push(
      "",
      "## Live-mode interpretation",
      "",
      "Live results are generated by requests to the configured local API. Provider token counts are used when returned; missing usage is estimated from serialized text at four characters per token. Cost rates must be explicitly configured and are not inferred from a model name.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function average(values: readonly number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function escapeMarkdown(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOrganizerIntent(value: unknown): value is OrganizerIntent {
  if (!isRecord(value) || !isRecord(value.profile) || !isRecord(value.expect)) return false;
  const profile = value.profile;
  return Number.isInteger(value.id) &&
    typeof value.text === "string" &&
    Array.isArray(profile.allergens) &&
    profile.allergens.every((item) => typeof item === "string") &&
    (profile.diet === undefined || ["veg", "jain", "eggetarian", "nonveg"].includes(String(profile.diet))) &&
    (profile.city === undefined || typeof profile.city === "string") &&
    (profile.budget === undefined || typeof profile.budget === "number");
}

function isRestaurant(value: unknown): value is Restaurant {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.city === "string" &&
    typeof value.cuisine === "string" &&
    typeof value.description === "string" &&
    typeof value.lat === "number" &&
    typeof value.lng === "number" &&
    typeof value.rating === "number" &&
    typeof value.open_hours === "string" &&
    typeof value.is_open === "boolean" &&
    typeof value.price_band === "number";
}

function isDish(value: unknown): value is Dish {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" &&
    typeof value.restaurant_id === "string" &&
    typeof value.name === "string" &&
    ["veg", "egg", "nonveg"].includes(String(value.veg_type)) &&
    typeof value.jain_friendly === "boolean" &&
    typeof value.spice_level === "number" &&
    typeof value.price === "number" &&
    typeof value.prep_minutes === "number" &&
    typeof value.rating === "number";
}
