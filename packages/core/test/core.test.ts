import assert from "node:assert/strict";
import test from "node:test";
import {
  cartEtaMinutes,
  calculatePrice,
  filterMenu,
  hasCompleteAllergenMetadata,
  isDishEligible,
  maxSubtotalForTotalBudget,
  normalizeAllergen,
  searchRestaurants,
  sanitizeCatalogText,
  travelMinutes,
} from "../src/index.js";
import type { Dish, Restaurant } from "../src/index.js";

const restaurant: Restaurant = {
  id: "R001",
  name: "Sample Kitchen",
  city: "Bengaluru",
  cuisine: "South Indian",
  description: "Sample",
  lat: 12.9716,
  lng: 77.5946,
  rating: 4.5,
  open_hours: "10:00-23:00",
  is_open: true,
  price_band: 2,
};

function dish(overrides: Partial<Dish> = {}): Dish {
  return {
    id: "D0001",
    restaurant_id: "R001",
    name: "Plain Dosa",
    veg_type: "veg",
    jain_friendly: true,
    spice_level: 1,
    allergens: [],
    price: 100,
    prep_minutes: 10,
    rating: 4,
    ...overrides,
  };
}

test("dietary rules distinguish egg from vegetarian and enforce Jain friendliness", () => {
  assert.equal(isDishEligible(dish({ veg_type: "egg" }), "veg"), false);
  assert.equal(isDishEligible(dish({ veg_type: "egg" }), "eggetarian"), true);
  assert.equal(isDishEligible(dish({ jain_friendly: false }), "jain"), false);
  assert.equal(isDishEligible(dish({ veg_type: "nonveg" }), "nonveg"), true);
  assert.equal(isDishEligible(dish({ veg_type: "veg" }), "nonveg"), false);
});

test("allergen checks include structured labels and available dish text, and fail closed on unknown metadata", () => {
  assert.equal(isDishEligible(dish({ allergens: ["groundnut"] }), undefined, ["peanut"]), false);
  assert.equal(isDishEligible(dish({ name: "Paneer dosa" }), undefined, ["dairy"]), false);
  assert.equal(isDishEligible(dish({ allergens: null }), undefined, ["peanut"]), false);
  assert.equal(isDishEligible(dish(), undefined, ["peanut"]), false);
  assert.equal(isDishEligible(dish({ allergens: ["unverified-label"] }), undefined, ["peanut"]), false);
  assert.equal(isDishEligible(dish(), undefined, []), true);
});

test("allergen aliases cover common ingredient names and normalize separators", () => {
  assert.equal(normalizeAllergen("  groundnuts  "), "peanut");
  assert.equal(normalizeAllergen("tree_nut"), "tree nuts");
  assert.equal(normalizeAllergen("   "), undefined);
  assert.equal(isDishEligible(dish({ name: "Badam Halwa", allergens: ["dairy"] }), undefined, ["tree nuts"]), false);
  assert.equal(isDishEligible(dish({ name: "Til Ladoo", allergens: ["dairy"] }), undefined, ["sesame"]), false);
  assert.equal(isDishEligible(dish({ name: "Plain Idli", allergens: ["dairy"] }), undefined, ["sesame"]), true);
});

test("allergen metadata is complete only when it contains recognized labels", () => {
  assert.equal(hasCompleteAllergenMetadata(["gluten"]), true);
  assert.equal(hasCompleteAllergenMetadata([]), false);
  assert.equal(hasCompleteAllergenMetadata(null), false);
  assert.equal(hasCompleteAllergenMetadata(["unverified-label"]), false);
});

test("menu filtering reports unsafe dishes and does not include them", () => {
  const result = filterMenu(
    [
      dish({ id: "D0001", allergens: ["soy"] }),
      dish({ id: "D0002", allergens: ["milk"] }),
      dish({ id: "D0003", allergens: ["gluten"] }),
    ],
    { excludeAllergens: ["dairy"], maxPrice: 100 },
  );
  assert.deepEqual(result.dishes.map(({ id }) => id), ["D0001", "D0003"]);
  assert.equal(result.filtered.dietaryOrAllergen, 1);
});

test("menu diet filters cannot weaken the saved profile restriction", () => {
  const result = filterMenu(
    [
      dish({ id: "D0001", veg_type: "veg" }),
      dish({ id: "D0002", veg_type: "nonveg" }),
    ],
    { diet: "nonveg", profileDiet: "veg" },
  );
  assert.deepEqual(result.dishes, []);
});

test("menu can include unavailable dishes only when requested", () => {
  const unavailable = dish({ available: false });
  assert.equal(filterMenu([unavailable]).dishes.length, 0);
  assert.deepEqual(filterMenu([unavailable], { includeUnavailable: true }).dishes, [unavailable]);
});

test("restaurant discovery applies profile eligibility, city, max price, and sort order", () => {
  const lowerRated = { ...restaurant, id: "R002", rating: 4 };
  const results = searchRestaurants(
    [lowerRated, restaurant],
    [
      dish({ id: "D0001", price: 100 }),
      dish({ id: "D0002", restaurant_id: "R002", price: 200 }),
    ],
    { city: "bengaluru", maxPrice: 150, preferences: { diet: "veg" } },
  );
  assert.deepEqual(results.map(({ restaurant: item }) => item.id), ["R001"]);
});

test("restaurant query can find eligible matching dish names", () => {
  const results = searchRestaurants(
    [restaurant],
    [
      dish({ id: "D0001", name: "Vegetable Samosa", allergens: ["soy"] }),
      dish({ id: "D0002", name: "Peanut Samosa", allergens: ["peanut"] }),
    ],
    {
      city: "Bengaluru",
      query: "samosa",
      maxPrice: 150,
      preferences: { diet: "veg", allergens: ["peanut"] },
    },
  );
  assert.deepEqual(results.map(({ restaurant: item }) => item.id), ["R001"]);
});

test("restaurant searches normalize the Bangalore alias to Bengaluru", () => {
  const results = searchRestaurants(
    [restaurant],
    [dish({ id: "D0001" })],
    { city: "Bangalore", diet: "veg", maxPrice: 500 },
  );
  assert.deepEqual(results.map(({ restaurant: item }) => item.id), ["R001"]);
});

test("restaurant searches apply both the requested diet and saved profile", () => {
  const results = searchRestaurants(
    [restaurant],
    [dish({ id: "D0001", veg_type: "nonveg" })],
    { diet: "nonveg", preferences: { diet: "veg" } },
  );
  assert.deepEqual(results, []);
});

test("closed restaurants are discovery-only and limits above 25 are rejected", () => {
  assert.equal(
    searchRestaurants([{ ...restaurant, is_open: false }], [dish()]).length,
    0,
  );
  assert.equal(
    searchRestaurants([{ ...restaurant, is_open: false }], [dish()], { includeClosed: true }).length,
    1,
  );
  assert.throws(() => searchRestaurants([restaurant], [dish()], { limit: 26 }), RangeError);
});

test("restaurant search rejects invalid rating, price, and ETA filters", () => {
  assert.throws(() => searchRestaurants([restaurant], [dish()], { maxPrice: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => searchRestaurants([restaurant], [dish()], { minRating: Number.NaN }), RangeError);
  assert.throws(() => searchRestaurants([restaurant], [dish()], { minRating: 5.1 }), RangeError);
  assert.throws(() => searchRestaurants([restaurant], [dish()], { maxEtaMin: 1.5 }), RangeError);
  assert.throws(() => searchRestaurants([restaurant], [dish()], { maxEtaMin: -1 }), RangeError);
});

test("ETA uses the city fallback and includes the five-minute base", () => {
  assert.equal(travelMinutes(restaurant), 5);
  assert.equal(
    cartEtaMinutes([{ dish: dish({ prep_minutes: 20 }), quantity: 1 }], restaurant),
    25,
  );
});

test("pricing charges delivery below threshold, waives it at threshold, and rejects invalid quantities", () => {
  assert.deepEqual(calculatePrice([{ dish: dish({ price: 100 }), quantity: 2 }]), {
    subtotal: 200,
    deliveryFee: 30,
    tax: 10,
    total: 240,
  });
  assert.equal(calculatePrice([{ dish: dish({ price: 500 }), quantity: 1 }]).deliveryFee, 0);
  assert.throws(() => calculatePrice([{ dish: dish(), quantity: 21 }]), RangeError);
});

test("maxSubtotalForTotalBudget accounts for delivery fee and rounded tax", () => {
  assert.equal(maxSubtotalForTotalBudget(150), 114);
  assert.equal(calculatePrice([{ dish: dish({ price: 114 }), quantity: 1 }]).total, 150);
  assert.equal(calculatePrice([{ dish: dish({ price: 115 }), quantity: 1 }]).total > 150, true);
  assert.equal(maxSubtotalForTotalBudget(300), 257);
  assert.equal(calculatePrice([{ dish: dish({ price: 257 }), quantity: 1 }]).total, 300);
  assert.equal(calculatePrice([{ dish: dish({ price: 258 }), quantity: 1 }]).total > 300, true);
  assert.equal(maxSubtotalForTotalBudget(350), 305);
  assert.equal(calculatePrice([{ dish: dish({ price: 305 }), quantity: 1 }]).total, 350);
  assert.equal(calculatePrice([{ dish: dish({ price: 306 }), quantity: 1 }]).total > 350, true);
  assert.equal(maxSubtotalForTotalBudget(20), -1);
});

test("pricing rejects excessive lines, non-integer prices, and unsafe totals", () => {
  assert.throws(
    () => calculatePrice(Array.from({ length: 31 }, () => ({ dish: dish(), quantity: 1 }))),
    RangeError,
  );
  assert.throws(() => calculatePrice([{ dish: dish({ price: 1.5 }), quantity: 1 }]), RangeError);
  assert.throws(
    () => calculatePrice([{ dish: dish({ price: Number.MAX_SAFE_INTEGER }), quantity: 1 }]),
    RangeError,
  );
});

test("catalog text sanitization strips markup, control characters, and excessive length", () => {
  assert.equal(sanitizeCatalogText("  <b>Hello</b>\u0000 &amp; world  "), "Hello & world");
  assert.equal(sanitizeCatalogText("abcdefgh", 4), "abcd");
});
