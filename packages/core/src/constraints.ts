import type { Diet, Dish } from "./types.js";

const ALLERGEN_TERMS: Readonly<Record<string, readonly string[]>> = {
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts"],
  dairy: [
    "dairy",
    "milk",
    "paneer",
    "cheese",
    "butter",
    "ghee",
    "curd",
    "yogurt",
    "yoghurt",
    "cream",
    "malai",
  ],
  gluten: ["gluten", "wheat", "maida", "bread", "roti", "naan", "bhature", "paratha"],
  soy: ["soy", "soya", "soybean"],
  egg: ["egg", "eggs", "omelette", "omelet"],
  "tree nuts": [
    "tree nut",
    "tree nuts",
    "tree_nut",
    "almond",
    "almonds",
    "cashew",
    "cashews",
    "walnut",
    "walnuts",
    "pistachio",
    "pistachios",
    "hazelnut",
    "pecan",
    "badam",
    "kaju",
  ],
  shellfish: [
    "shellfish",
    "prawn",
    "prawns",
    "shrimp",
    "crab",
    "lobster",
    "crayfish",
    "crustacean",
  ],
  fish: ["fish", "machli", "machhli"],
  sesame: ["sesame", "til"],
  mustard: ["mustard"],
};

export function normalizeAllergen(value: string): string | undefined {
  const normalized = value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!normalized) return undefined;
  return Object.entries(ALLERGEN_TERMS).find(([, terms]) =>
    terms.some((term) => term === normalized),
  )?.[0];
}

export function hasCompleteAllergenMetadata(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every((allergen) =>
      typeof allergen === "string" && normalizeAllergen(allergen) !== undefined,
    );
}

export function matchesAllergen(
  dish: Dish,
  requestedAllergen: string,
): boolean {
  const category = normalizeAllergen(requestedAllergen);
  if (!category) return true;

  const structured = dish.allergens;
  if (!hasCompleteAllergenMetadata(structured)) {
    return true;
  }
  if (structured.some((value: string) => normalizeAllergen(value) === category)) {
    return true;
  }

  const terms = ALLERGEN_TERMS[category] ?? [];
  const searchableText = `${dish.name} ${dish.description ?? ""}`.toLowerCase();
  return terms.some((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z])${escaped}(?=$|[^a-z])`, "i").test(searchableText);
  });
}

export function isDishEligible(
  dish: Dish,
  diet?: Diet,
  excludedAllergens: readonly string[] = [],
): boolean {
  if (diet === "veg" && dish.veg_type !== "veg") return false;
  if (diet === "jain" && (dish.veg_type !== "veg" || !dish.jain_friendly)) return false;
  if (diet === "eggetarian" && dish.veg_type === "nonveg") return false;
  if (diet === "nonveg" && dish.veg_type !== "nonveg") return false;
  return !excludedAllergens.some((allergen) => matchesAllergen(dish, allergen));
}
