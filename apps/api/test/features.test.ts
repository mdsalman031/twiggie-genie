import assert from "node:assert/strict";
import { test } from "node:test";
import type { Dish, Restaurant } from "@twiggy-genie/core";
import {
  buildContextualSuggestions,
  buildPreferenceMemory,
  formatPreferenceMemoryNote,
  getTimeOfDayContext,
} from "../src/features.js";

test("preference memory ignores cancelled orders and finds usual restaurant and dish", () => {
  const memory = buildPreferenceMemory([
    {
      id: "o1",
      restaurantId: "R001",
      restaurantName: "Meghana Foods",
      cuisine: "Biryani",
      city: "Bengaluru",
      status: "DELIVERED",
      placedAt: new Date("2026-12-20T12:00:00Z"),
      snapshot: {
        cart: {
          items: [
            { dishId: "D0001", name: "Paneer Biryani", quantity: 2, unitPrice: 280 },
          ],
        },
      },
    },
    {
      id: "o2",
      restaurantId: "R001",
      restaurantName: "Meghana Foods",
      cuisine: "Biryani",
      city: "Bengaluru",
      status: "DELIVERED",
      placedAt: new Date("2026-12-21T12:00:00Z"),
      snapshot: {
        cart: {
          items: [
            { dishId: "D0001", name: "Paneer Biryani", quantity: 1, unitPrice: 290 },
          ],
        },
      },
    },
    {
      id: "o3",
      restaurantId: "R002",
      restaurantName: "Cancelled Spot",
      cuisine: "Cafe",
      city: "Bengaluru",
      status: "CANCELLED",
      placedAt: new Date("2026-12-22T12:00:00Z"),
      snapshot: {
        cart: {
          items: [
            { dishId: "D0009", name: "Cold Coffee", quantity: 5, unitPrice: 120 },
          ],
        },
      },
    },
  ]);

  assert.equal(memory.total_orders, 2);
  assert.equal(memory.usual_restaurants.length, 1);
  assert.equal(memory.usual_restaurants[0]?.name, "Meghana Foods");
  assert.equal(memory.usual_restaurants[0]?.order_count, 2);
  assert.equal(memory.usual_dishes[0]?.name, "Paneer Biryani");
  assert.equal(memory.usual_dishes[0]?.total_quantity, 3);
  assert.equal(memory.usual_dishes[0]?.unit_price, 290);
  assert.equal(memory.suggestion, "Your usual Paneer Biryani from Meghana Foods?");
  const note = formatPreferenceMemoryNote(memory);
  assert.match(note, /Meghana Foods/);
  assert.match(note, /Paneer Biryani/);
});

test("time of day context classifies IST meal slots accurately", () => {
  // 08:00 IST = 02:30 UTC
  assert.equal(getTimeOfDayContext(new Date("2026-12-26T02:30:00Z")).slot, "breakfast");
  // 13:00 IST = 07:30 UTC
  assert.equal(getTimeOfDayContext(new Date("2026-12-26T07:30:00Z")).slot, "lunch");
  // 17:00 IST = 11:30 UTC
  assert.equal(getTimeOfDayContext(new Date("2026-12-26T11:30:00Z")).slot, "evening_snack");
  // 20:30 IST = 15:00 UTC
  assert.equal(getTimeOfDayContext(new Date("2026-12-26T15:00:00Z")).slot, "dinner");
  // 23:30 IST = 18:00 UTC
  assert.equal(getTimeOfDayContext(new Date("2026-12-26T18:00:00Z")).slot, "late_night");
});

test("contextual suggestions enforce open restaurants, diet, and allergens", () => {
  const restaurants: Restaurant[] = [
    {
      id: "R001",
      name: "Closed Biryani",
      city: "Bengaluru",
      cuisine: "Biryani",
      description: "",
      lat: 12.97,
      lng: 77.59,
      rating: 4.9,
      open_hours: "11:00-22:00",
      is_open: false,
      price_band: 2,
    },
    {
      id: "R002",
      name: "Open South Indian",
      city: "Bengaluru",
      cuisine: "South Indian",
      description: "",
      lat: 12.971,
      lng: 77.595,
      rating: 4.5,
      open_hours: "07:00-22:00",
      is_open: true,
      price_band: 1,
    },
    {
      id: "R003",
      name: "Other City Cafe",
      city: "Mumbai",
      cuisine: "Cafe",
      description: "",
      lat: 19.07,
      lng: 72.87,
      rating: 4.8,
      open_hours: "08:00-22:00",
      is_open: true,
      price_band: 2,
    },
  ];
  const dishes: Dish[] = [
    {
      id: "D0001",
      restaurant_id: "R001",
      name: "Veg Biryani",
      veg_type: "veg",
      jain_friendly: false,
      spice_level: 2,
      allergens: ["none"],
      price: 200,
      prep_minutes: 15,
      rating: 4.8,
      available: true,
    },
    {
      id: "D0002",
      restaurant_id: "R002",
      name: "Peanut Chutney Dosa",
      veg_type: "veg",
      jain_friendly: false,
      spice_level: 1,
      allergens: ["peanut"],
      price: 120,
      prep_minutes: 10,
      rating: 4.9,
      available: true,
    },
    {
      id: "D0003",
      restaurant_id: "R002",
      name: "Plain Idli",
      veg_type: "veg",
      jain_friendly: true,
      spice_level: 0,
      allergens: ["dairy"],
      price: 90,
      prep_minutes: 8,
      rating: 4.4,
      available: true,
    },
    {
      id: "D0004",
      restaurant_id: "R002",
      name: "Chicken Dosa",
      veg_type: "nonveg",
      jain_friendly: false,
      spice_level: 2,
      allergens: ["dairy"],
      price: 180,
      prep_minutes: 12,
      rating: 4.9,
      available: true,
    },
  ];

  const suggestions = buildContextualSuggestions({
    restaurants,
    dishes,
    preferences: { diet: "veg", allergens: ["peanut"], city: "Bengaluru" },
    timeContext: getTimeOfDayContext(new Date("2026-12-26T02:30:00Z")), // breakfast
    weather: { temperature_c: 22, condition: "rainy", summary: "Rainy, 22°C", source: "open-meteo" },
  });

  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0]?.restaurant_id, "R002");
  assert.equal(suggestions[0]?.dish_id, "D0003");
  assert.equal(suggestions[0]?.dish_name, "Plain Idli");
});
