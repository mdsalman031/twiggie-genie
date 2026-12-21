import "dotenv/config";
import { readFile } from "node:fs/promises";
import { Prisma, PrismaClient } from "@prisma/client";
import type { Dish, Restaurant } from "@twiggy-genie/core";

const prisma = new PrismaClient();

async function seed(): Promise<void> {
  const [restaurants, dishes] = await Promise.all([
    readFile(new URL("../restaurants.json", import.meta.url), "utf8").then(
      (contents) => JSON.parse(contents) as Restaurant[],
    ),
    readFile(new URL("../dishes.json", import.meta.url), "utf8").then(
      (contents) => JSON.parse(contents) as Dish[],
    ),
  ]);

  await prisma.$transaction(
    async (transaction) => {
      await transaction.restaurant.createMany({
        data: restaurants.map((restaurant) => ({
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          cuisine: restaurant.cuisine,
          description: restaurant.description,
          latitude: restaurant.lat,
          longitude: restaurant.lng,
          rating: restaurant.rating,
          openHours: restaurant.open_hours,
          isOpen: restaurant.is_open,
          priceBand: restaurant.price_band,
          rawData: restaurant as unknown as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });

      for (let offset = 0; offset < dishes.length; offset += 500) {
        const batch = dishes.slice(offset, offset + 500);
        await transaction.dish.createMany({
          data: batch.map((dish) => ({
            id: dish.id,
            restaurantId: dish.restaurant_id,
            name: dish.name,
            vegType: dish.veg_type,
            jainFriendly: dish.jain_friendly,
            spiceLevel: dish.spice_level,
            allergens: dish.allergens as Prisma.InputJsonValue,
            price: dish.price,
            prepMinutes: dish.prep_minutes,
            rating: dish.rating,
            rawData: dish as unknown as Prisma.InputJsonValue,
          })),
          skipDuplicates: true,
        });
      }
    },
    { timeout: 60_000 },
  );
  console.log(`Seeded organizer catalog without deleting existing records: ${restaurants.length} restaurants, ${dishes.length} dishes.`);
}

seed()
  .catch((error: unknown) => {
    console.error("Dataset seeding failed.", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
