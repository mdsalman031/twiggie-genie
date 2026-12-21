import { isDishEligible } from "./constraints.js";
import type {
  Coordinates,
  CartLine,
  Dish,
  MenuFilters,
  Restaurant,
  SearchFilters,
  UserPreferences,
} from "./types.js";

export const CITY_CENTROIDS: Readonly<Record<string, Coordinates>> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};

const CITY_ALIASES: Readonly<Record<string, string>> = {
  bangalore: "bengaluru",
};

export function normalizeCityName(value: string): string | undefined {
  const normalized = value.trim().toLocaleLowerCase();
  if (!normalized) return undefined;
  const canonical = CITY_ALIASES[normalized] ?? normalized;
  return Object.keys(CITY_CENTROIDS).find((city) => city.toLocaleLowerCase() === canonical);
}

export interface MenuResult {
  dishes: Dish[];
  filtered: {
    dietaryOrAllergen: number;
    priceOrSpice: number;
    unavailable: number;
  };
}

export interface RestaurantResult {
  restaurant: Restaurant;
  etaMinutes: number;
}

export function sanitizeCatalogText(value: string, maxLength = 500): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:lt|gt|amp|quot|#39);/gi, (entity) => {
      const decoded: Record<string, string> = {
        "&lt;": "<",
        "&gt;": ">",
        "&amp;": "&",
        "&quot;": '"',
        "&#39;": "'",
      };
      return decoded[entity.toLowerCase()] ?? " ";
    })
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function haversineKm(from: Coordinates, to: Coordinates): number {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const latDelta = radians(to.lat - from.lat);
  const lngDelta = radians(to.lng - from.lng);
  const a =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(radians(from.lat)) * Math.cos(radians(to.lat)) * Math.sin(lngDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function travelMinutes(
  restaurant: Pick<Restaurant, "lat" | "lng" | "city">,
  userCoordinates?: Coordinates,
): number {
  const origin = userCoordinates ?? CITY_CENTROIDS[restaurant.city];
  if (!origin) {
    throw new Error(`No documented delivery coordinate fallback for city "${restaurant.city}".`);
  }
  return 5 + Math.ceil((haversineKm(origin, restaurant) / 25) * 60);
}

export function dishEtaMinutes(
  dish: Pick<Dish, "prep_minutes">,
  restaurant: Pick<Restaurant, "lat" | "lng" | "city">,
  coordinates?: Coordinates,
): number {
  return dish.prep_minutes + travelMinutes(restaurant, coordinates);
}

export function cartEtaMinutes(
  lines: readonly CartLine[],
  restaurant: Pick<Restaurant, "lat" | "lng" | "city">,
  coordinates?: Coordinates,
): number {
  const maximumPrep = lines.length
    ? Math.max(...lines.map(({ dish }) => dish.prep_minutes))
    : 0;
  return maximumPrep + travelMinutes(restaurant, coordinates);
}

export function filterMenu(
  dishes: readonly Dish[],
  filters: MenuFilters = {},
): MenuResult {
  const result: MenuResult = {
    dishes: [],
    filtered: { dietaryOrAllergen: 0, priceOrSpice: 0, unavailable: 0 },
  };

  for (const dish of dishes) {
    if (dish.available === false && !filters.includeUnavailable) {
      result.filtered.unavailable += 1;
      continue;
    }
    if (
      !isDishEligible(dish, filters.diet, filters.excludeAllergens ?? []) ||
      !isDishEligible(dish, filters.profileDiet, filters.excludeAllergens ?? [])
    ) {
      result.filtered.dietaryOrAllergen += 1;
      continue;
    }
    if (
      (filters.maxPrice !== undefined && dish.price > filters.maxPrice) ||
      (filters.maxSpice !== undefined && dish.spice_level > filters.maxSpice) ||
      (filters.query !== undefined && !matchesQuery(dish.name, filters.query))
    ) {
      result.filtered.priceOrSpice += 1;
      continue;
    }
    result.dishes.push(dish);
  }
  return result;
}

export function searchRestaurants(
  restaurants: readonly Restaurant[],
  dishes: readonly Dish[],
  filters: SearchFilters = {},
): RestaurantResult[] {
  const limit = filters.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new RangeError("limit must be an integer from 1 to 25.");
  }
  if (
    filters.maxPrice !== undefined &&
    (!Number.isFinite(filters.maxPrice) || filters.maxPrice < 0)
  ) {
    throw new RangeError("maxPrice must be a finite number zero or greater.");
  }
  if (
    filters.minRating !== undefined &&
    (!Number.isFinite(filters.minRating) || filters.minRating < 0 || filters.minRating > 5)
  ) {
    throw new RangeError("minRating must be between 0 and 5.");
  }
  if (
    filters.maxEtaMin !== undefined &&
    (!Number.isInteger(filters.maxEtaMin) || filters.maxEtaMin < 0)
  ) {
    throw new RangeError("maxEtaMin must be a non-negative integer.");
  }

  const { query, maxPrice, maxEtaMin } = filters;
  const preferences = filters.preferences;
  const excludedAllergens = preferences?.allergens ?? [];
  const byRestaurant = new Map<string, Dish[]>();
  for (const dish of dishes) {
    const list = byRestaurant.get(dish.restaurant_id) ?? [];
    list.push(dish);
    byRestaurant.set(dish.restaurant_id, list);
  }

  const eligibleFor = (restaurantId: string): Dish[] =>
    (byRestaurant.get(restaurantId) ?? []).filter((dish) =>
      isDishEligible(dish, preferences?.diet, excludedAllergens) &&
      isDishEligible(dish, filters.diet, excludedAllergens),
    );

  const results: RestaurantResult[] = [];
  const city = filters.city?.trim();
  const normalizedCity = city
    ? (normalizeCityName(city) ?? city).toLocaleLowerCase()
    : undefined;
  for (const restaurant of restaurants) {
    if (!filters.includeClosed && !restaurant.is_open) continue;
    if (normalizedCity && restaurant.city.toLocaleLowerCase() !== normalizedCity) continue;
    if (filters.cuisine && restaurant.cuisine.toLowerCase() !== filters.cuisine.toLowerCase()) continue;
    if (filters.minRating !== undefined && restaurant.rating < filters.minRating) continue;

    const eligible = eligibleFor(restaurant.id);
    const availableEligible = eligible.filter((dish) => dish.available !== false);
    if (filters.diet && availableEligible.length === 0) continue;

    const restaurantMatchesQuery =
      query === undefined ||
      matchesQuery(`${restaurant.name} ${restaurant.cuisine}`, query);
    const matchingDishes =
      query === undefined
        ? availableEligible
        : availableEligible.filter((dish) => matchesQuery(dish.name, query));

    if (query && !restaurantMatchesQuery && matchingDishes.length === 0) continue;
    if (
      filters.vegOnly &&
      !eligible.some((dish) => dish.veg_type === "veg" && dish.available !== false)
    ) {
      continue;
    }

    const candidates = restaurantMatchesQuery ? availableEligible : matchingDishes;
    if (maxPrice !== undefined && !candidates.some((dish) => dish.price <= maxPrice)) {
      continue;
    }

    if (maxEtaMin !== undefined) {
      if (candidates.length === 0) continue;
      const minimumPrep = Math.min(...candidates.map((dish) => dish.prep_minutes));
      const eta = minimumPrep + travelMinutes(restaurant, preferences?.coordinates);
      if (eta > maxEtaMin) continue;
    }

    const etaCandidates = candidates.length > 0 ? candidates : availableEligible;
    const minimumPrep = etaCandidates.length
      ? Math.min(...etaCandidates.map((dish) => dish.prep_minutes))
      : 0;
    const etaMinutes = minimumPrep + travelMinutes(restaurant, preferences?.coordinates);
    results.push({ restaurant, etaMinutes });
  }

  results.sort(
      (a, b) =>
        b.restaurant.rating - a.restaurant.rating ||
        a.etaMinutes - b.etaMinutes ||
        a.restaurant.id.localeCompare(b.restaurant.id),
  );
  return results.slice(0, limit);
}

function matchesQuery(value: string, query: string): boolean {
  return value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
}
