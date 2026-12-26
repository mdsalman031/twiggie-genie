import {
  CITY_CENTROIDS,
  isDishEligible,
  normalizeCityName,
  sanitizeCatalogText,
  travelMinutes,
  type Dish,
  type Restaurant,
  type UserPreferences,
} from "@twiggy-genie/core";

export interface PastOrderSummaryInput {
  id: string;
  restaurantId: string;
  restaurantName: string;
  cuisine: string;
  city: string;
  status: string;
  placedAt: Date;
  snapshot: unknown;
}

export interface UsualRestaurant {
  restaurant_id: string;
  name: string;
  cuisine: string;
  city: string;
  order_count: number;
  last_ordered_at: string;
}

export interface UsualDish {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  order_count: number;
  total_quantity: number;
  unit_price: number | null;
}

export interface PreferenceMemory {
  total_orders: number;
  usual_restaurants: UsualRestaurant[];
  usual_dishes: UsualDish[];
  suggestion: string | null;
}

interface SnapshotItem {
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number | null;
}

function readSnapshotItems(snapshot: unknown): SnapshotItem[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
  const cart = (snapshot as Record<string, unknown>).cart;
  if (!cart || typeof cart !== "object" || Array.isArray(cart)) return [];
  const items = (cart as Record<string, unknown>).items;
  if (!Array.isArray(items)) return [];
  const parsed: SnapshotItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.dishId !== "string" || typeof record.name !== "string") continue;
    const quantity = typeof record.quantity === "number" && Number.isInteger(record.quantity) && record.quantity > 0
      ? record.quantity
      : 1;
    const unitPrice = typeof record.unitPrice === "number" && Number.isFinite(record.unitPrice)
      ? record.unitPrice
      : null;
    parsed.push({
      dishId: record.dishId,
      name: sanitizeCatalogText(record.name, 120),
      quantity,
      unitPrice,
    });
  }
  return parsed;
}

export function buildPreferenceMemory(orders: readonly PastOrderSummaryInput[]): PreferenceMemory {
  const validOrders = orders.filter((order) => order.status !== "CANCELLED");
  if (validOrders.length === 0) {
    return {
      total_orders: 0,
      usual_restaurants: [],
      usual_dishes: [],
      suggestion: null,
    };
  }

  const restaurantMap = new Map<string, UsualRestaurant>();
  const dishMap = new Map<string, UsualDish>();

  for (const order of validOrders) {
    const existingRestaurant = restaurantMap.get(order.restaurantId);
    const placedIso = order.placedAt.toISOString();
    if (existingRestaurant) {
      existingRestaurant.order_count += 1;
      if (placedIso > existingRestaurant.last_ordered_at) {
        existingRestaurant.last_ordered_at = placedIso;
      }
    } else {
      restaurantMap.set(order.restaurantId, {
        restaurant_id: order.restaurantId,
        name: sanitizeCatalogText(order.restaurantName, 120),
        cuisine: sanitizeCatalogText(order.cuisine, 64),
        city: order.city,
        order_count: 1,
        last_ordered_at: placedIso,
      });
    }

    const items = readSnapshotItems(order.snapshot);
    const seenDishesInOrder = new Set<string>();
    for (const item of items) {
      const existingDish = dishMap.get(item.dishId);
      if (existingDish) {
        existingDish.total_quantity += item.quantity;
        if (!seenDishesInOrder.has(item.dishId)) {
          existingDish.order_count += 1;
          seenDishesInOrder.add(item.dishId);
        }
        if (item.unitPrice !== null) existingDish.unit_price = item.unitPrice;
      } else {
        seenDishesInOrder.add(item.dishId);
        dishMap.set(item.dishId, {
          dish_id: item.dishId,
          name: item.name,
          restaurant_id: order.restaurantId,
          restaurant_name: sanitizeCatalogText(order.restaurantName, 120),
          order_count: 1,
          total_quantity: item.quantity,
          unit_price: item.unitPrice,
        });
      }
    }
  }

  const usual_restaurants = [...restaurantMap.values()]
    .sort((a, b) =>
      b.order_count - a.order_count ||
      b.last_ordered_at.localeCompare(a.last_ordered_at) ||
      a.restaurant_id.localeCompare(b.restaurant_id),
    )
    .slice(0, 3);

  const usual_dishes = [...dishMap.values()]
    .sort((a, b) =>
      b.order_count - a.order_count ||
      b.total_quantity - a.total_quantity ||
      a.dish_id.localeCompare(b.dish_id),
    )
    .slice(0, 5);

  const topRestaurant = usual_restaurants[0];
  const topDish = usual_dishes.find((dish) => dish.restaurant_id === topRestaurant?.restaurant_id) ?? usual_dishes[0];
  const suggestion = topRestaurant
    ? topDish && topDish.restaurant_id === topRestaurant.restaurant_id
      ? `Your usual ${topDish.name} from ${topRestaurant.name}?`
      : `Your usual from ${topRestaurant.name}?`
    : null;

  return {
    total_orders: validOrders.length,
    usual_restaurants,
    usual_dishes,
    suggestion,
  };
}

export function formatPreferenceMemoryNote(memory: PreferenceMemory): string {
  if (memory.total_orders === 0 || memory.usual_restaurants.length === 0) return "";
  const restaurantSummary = memory.usual_restaurants
    .map((item) => `${item.name} (${item.cuisine}, ${item.city}, ${item.order_count}x)`)
    .join("; ");
  const dishSummary = memory.usual_dishes
    .slice(0, 3)
    .map((item) => `${item.name} from ${item.restaurant_name} (${item.order_count}x)`)
    .join("; ");
  return [
    `- Past order memory (${memory.total_orders} orders):`,
    `  - Frequent restaurants: ${restaurantSummary}`,
    ...(dishSummary ? [`  - Frequent dishes: ${dishSummary}`] : []),
    `  - If the user asks vaguely for "my usual" or a quick repeat, mention ${memory.suggestion ?? "their favorite restaurant"} as a suggestion—still verify availability, restrictions, and preview before ordering.`,
  ].join("\n");
}

export type MealSlot = "breakfast" | "lunch" | "evening_snack" | "dinner" | "late_night";

export interface TimeOfDayContext {
  slot: MealSlot;
  label: string;
  hourIst: number;
  preferredCuisines: readonly string[];
  headline: string;
}

export function getTimeOfDayContext(date: Date = new Date()): TimeOfDayContext {
  const formatter = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    hour12: false,
  });
  const rawHour = Number(formatter.format(date));
  const hourIst = Number.isFinite(rawHour) ? rawHour % 24 : date.getUTCHours();

  if (hourIst >= 5 && hourIst < 11) {
    return {
      slot: "breakfast",
      label: "Morning breakfast",
      hourIst,
      preferredCuisines: ["South Indian", "Cafe", "Bakery", "Healthy"],
      headline: "Good morning — light, quick breakfast picks",
    };
  }
  if (hourIst >= 11 && hourIst < 15) {
    return {
      slot: "lunch",
      label: "Midday lunch",
      hourIst,
      preferredCuisines: ["North Indian", "South Indian", "Biryani", "Healthy"],
      headline: "Lunchtime — filling midday favorites",
    };
  }
  if (hourIst >= 15 && hourIst < 19) {
    return {
      slot: "evening_snack",
      label: "Evening snacks",
      hourIst,
      preferredCuisines: ["Street Food", "Cafe", "Bakery", "Chinese", "Desserts"],
      headline: "Evening chai time — crisp bites & snacks",
    };
  }
  if (hourIst >= 19 && hourIst < 23) {
    return {
      slot: "dinner",
      label: "Dinner",
      hourIst,
      preferredCuisines: ["North Indian", "Biryani", "Italian", "Chinese"],
      headline: "Dinner hour — comforting evening plates",
    };
  }
  return {
    slot: "late_night",
    label: "Late night",
    hourIst,
    preferredCuisines: ["Biryani", "Fast Food", "Chinese", "Desserts"],
    headline: "Late-night cravings — warm, fast options",
  };
}

export interface WeatherContext {
  temperature_c: number;
  condition: "rainy" | "hot" | "cool" | "pleasant";
  summary: string;
  source: "open-meteo";
}

function classifyWmoWeather(code: number, temperatureC: number): {
  condition: WeatherContext["condition"];
  summary: string;
} {
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99)) {
    return { condition: "rainy", summary: `Rainy, ${Math.round(temperatureC)}°C — great for hot comfort food` };
  }
  if (temperatureC >= 32) {
    return { condition: "hot", summary: `Warm, ${Math.round(temperatureC)}°C — light meals & cool treats` };
  }
  if (temperatureC <= 18) {
    return { condition: "cool", summary: `Cool, ${Math.round(temperatureC)}°C — warm, spiced bowls` };
  }
  return { condition: "pleasant", summary: `Pleasant, ${Math.round(temperatureC)}°C — anything goes` };
}

export async function fetchCityWeather(
  city: string | undefined,
  coordinates?: { lat: number; lng: number },
): Promise<WeatherContext | null> {
  if (process.env.DISABLE_WEATHER_FETCH === "true") return null;
  const canonicalCity = city ? normalizeCityName(city) : undefined;
  const target = coordinates ?? (canonicalCity ? CITY_CENTROIDS[canonicalCity] : undefined);
  if (!target) return null;

  try {
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.searchParams.set("latitude", String(target.lat));
    url.searchParams.set("longitude", String(target.lng));
    url.searchParams.set("current", "temperature_2m,weather_code");
    url.searchParams.set("timezone", "Asia/Kolkata");

    const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const current = (data as Record<string, unknown>).current;
    if (!current || typeof current !== "object" || Array.isArray(current)) return null;
    const temp = (current as Record<string, unknown>).temperature_2m;
    const code = (current as Record<string, unknown>).weather_code;
    if (typeof temp !== "number" || !Number.isFinite(temp) || typeof code !== "number") return null;
    const classified = classifyWmoWeather(code, temp);
    return {
      temperature_c: temp,
      condition: classified.condition,
      summary: classified.summary,
      source: "open-meteo",
    };
  } catch {
    return null;
  }
}

export interface ContextualSuggestion {
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  city: string;
  rating: number;
  eta_estimate_minutes: number;
  dish_id: string;
  dish_name: string;
  price: number;
  reason: string;
  prompt: string;
}

export function buildContextualSuggestions(input: {
  restaurants: readonly Restaurant[];
  dishes: readonly Dish[];
  preferences: UserPreferences;
  city?: string;
  budget?: number | null;
  timeContext: TimeOfDayContext;
  weather: WeatherContext | null;
  limit?: number;
}): ContextualSuggestion[] {
  const limit = Math.max(1, Math.min(6, input.limit ?? 3));
  const targetCity = input.city
    ? (normalizeCityName(input.city) ?? input.city).toLocaleLowerCase()
    : input.preferences.city
      ? (normalizeCityName(input.preferences.city) ?? input.preferences.city).toLocaleLowerCase()
      : undefined;

  const weatherPreferredCuisines =
    input.weather?.condition === "rainy"
      ? ["Street Food", "North Indian", "Chinese", "Cafe"]
      : input.weather?.condition === "hot"
        ? ["Healthy", "Desserts", "South Indian", "Cafe"]
        : input.weather?.condition === "cool"
          ? ["North Indian", "Biryani", "Chinese", "Cafe"]
          : [];

  const byRestaurant = new Map<string, Dish[]>();
  for (const dish of input.dishes) {
    if (dish.available === false) continue;
    if (!isDishEligible(dish, input.preferences.diet, input.preferences.allergens ?? [])) continue;
    if (input.budget !== null && input.budget !== undefined && dish.price > input.budget) continue;
    const list = byRestaurant.get(dish.restaurant_id) ?? [];
    list.push(dish);
    byRestaurant.set(dish.restaurant_id, list);
  }

  const scored: Array<{ score: number; suggestion: ContextualSuggestion }> = [];
  for (const restaurant of input.restaurants) {
    if (!restaurant.is_open) continue;
    if (targetCity && restaurant.city.toLocaleLowerCase() !== targetCity) continue;
    const candidates = byRestaurant.get(restaurant.id);
    if (!candidates?.length) continue;

    const cuisineLower = restaurant.cuisine.toLocaleLowerCase();
    const timeMatch = input.timeContext.preferredCuisines.some(
      (c) => c.toLocaleLowerCase() === cuisineLower,
    );
    const weatherMatch = weatherPreferredCuisines.some(
      (c) => c.toLocaleLowerCase() === cuisineLower,
    );

    const bestDish = [...candidates].sort((a, b) => b.rating - a.rating || a.price - b.price)[0];
    if (!bestDish) continue;

    const eta = bestDish.prep_minutes + travelMinutes(restaurant, input.preferences.coordinates);
    const score =
      restaurant.rating * 2 +
      (timeMatch ? 4 : 0) +
      (weatherMatch ? 3 : 0) +
      (eta <= 30 ? 1 : 0);

    const reason = weatherMatch && input.weather
      ? `${input.timeContext.label} · ${input.weather.condition}`
      : timeMatch
        ? `${input.timeContext.label} pick`
        : `Top-rated in ${restaurant.city}`;

    const safeRestaurantName = sanitizeCatalogText(restaurant.name, 120);
    const safeDishName = sanitizeCatalogText(bestDish.name, 120);
    scored.push({
      score,
      suggestion: {
        restaurant_id: restaurant.id,
        restaurant_name: safeRestaurantName,
        cuisine: sanitizeCatalogText(restaurant.cuisine, 64),
        city: restaurant.city,
        rating: restaurant.rating,
        eta_estimate_minutes: eta,
        dish_id: bestDish.id,
        dish_name: safeDishName,
        price: bestDish.price,
        reason,
        prompt: `Show me ${safeDishName} from ${safeRestaurantName} in ${restaurant.city}.`,
      },
    });
  }

  return scored
    .sort((a, b) =>
      b.score - a.score ||
      a.suggestion.eta_estimate_minutes - b.suggestion.eta_estimate_minutes ||
      a.suggestion.restaurant_id.localeCompare(b.suggestion.restaurant_id),
    )
    .slice(0, limit)
    .map(({ suggestion }) => suggestion);
}
