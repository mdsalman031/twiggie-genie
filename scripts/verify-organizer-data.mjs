import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const manifestPath = resolve(root, "data/generated/organizer-sha256.json");
const expectedHashes = JSON.parse(await readFile(manifestPath, "utf8"));
const expectedFiles = [
  ["restaurants.csv", "restaurants.csv"],
  ["restaurants.json", "restaurants.json"],
  ["dishes.csv", "dishes.csv"],
  ["dishes.json", "dishes.json"],
  ["intents.json", "intents.json"],
  ["README.md", "data/organizer-README.md"],
];

for (const [manifestKey, relativePath] of expectedFiles) {
  const contents = await readFile(resolve(root, relativePath));
  const actualHash = createHash("sha256").update(contents).digest("hex").toUpperCase();
  if (actualHash !== expectedHashes[manifestKey]) {
    throw new Error(`Organizer file integrity check failed: ${relativePath}`);
  }
}

const restaurants = JSON.parse(await readFile(resolve(root, "restaurants.json"), "utf8"));
const dishes = JSON.parse(await readFile(resolve(root, "dishes.json"), "utf8"));
const intents = JSON.parse(await readFile(resolve(root, "intents.json"), "utf8"));

if (restaurants.length !== 120 || dishes.length !== 3000 || intents.length !== 40) {
  throw new Error("Organizer dataset record counts do not match the published dataset.");
}

const restaurantIds = new Set(restaurants.map(({ id }) => id));
const expectedRestaurantIds = new Set(
  Array.from({ length: 120 }, (_, index) => `R${String(index + 1).padStart(3, "0")}`),
);
if (
  restaurantIds.size !== 120 ||
  [...expectedRestaurantIds].some((id) => !restaurantIds.has(id))
) {
  throw new Error("Organizer restaurant IDs are missing, duplicated, or malformed.");
}

const dishesPerRestaurant = new Map();
const dishIds = new Set();
for (const dish of dishes) {
  dishIds.add(dish.id);
  dishesPerRestaurant.set(dish.restaurant_id, (dishesPerRestaurant.get(dish.restaurant_id) ?? 0) + 1);
}
const expectedDishIds = new Set(
  Array.from({ length: 3000 }, (_, index) => `D${String(index + 1).padStart(4, "0")}`),
);
if (
  dishIds.size !== 3000 ||
  [...expectedDishIds].some((id) => !dishIds.has(id)) ||
  dishesPerRestaurant.size !== 120 ||
  [...dishesPerRestaurant.values()].some((count) => count !== 25)
) {
  throw new Error("Organizer dish IDs or per-restaurant counts are invalid.");
}
if (!dishes.every(({ restaurant_id }) => restaurantIds.has(restaurant_id))) {
  throw new Error("An organizer dish references an unknown restaurant.");
}
const expectedCities = new Set(["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"]);
if (
  new Set(restaurants.map(({ city }) => city)).size !== expectedCities.size ||
  [...expectedCities].some((city) => !restaurants.some((restaurant) => restaurant.city === city))
) {
  throw new Error("Organizer restaurant cities do not match the six supported cities.");
}

console.log("Organizer checksums and dataset shape verified.");
