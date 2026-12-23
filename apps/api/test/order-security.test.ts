import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { createApiApp } from "../src/api-app.js";

type Query = Record<string, any>;

interface MemoryState {
  profiles: Map<string, Query>;
  carts: Map<string, Query>;
  confirmations: Query[];
  orders: Query[];
  restaurant: Query;
}

function createOrderFixture(options: {
  price?: number;
  budget?: number | null;
  dishName?: string;
  dishAllergens?: string[];
  profileAllergens?: string[];
} = {}) {
  const userIds = { owner: "user-owner", other: "user-other" };
  const tokens = new Map([
    [hashToken("owner-token"), userIds.owner],
    [hashToken("other-token"), userIds.other],
  ]);
  const restaurant = {
    id: "R001",
    name: "Test Restaurant",
    city: "Hyderabad",
    cuisine: "South Indian",
    description: "Test restaurant",
    latitude: 17.385,
    longitude: 78.4867,
    rating: 4.5,
    openHours: "10:00-23:00",
    isOpen: true,
    priceBand: 1,
  };
  const dish = {
    id: "D0001",
    restaurantId: restaurant.id,
    name: options.dishName ?? "Plain Dosa",
    vegType: "veg",
    jainFriendly: true,
    spiceLevel: 0,
    allergens: options.dishAllergens ?? ["soy"],
    price: options.price ?? 100,
    prepMinutes: 10,
    rating: 4.5,
    description: null,
    available: true,
    rawData: {},
  };
  const profiles = new Map<string, Query>();
  for (const userId of Object.values(userIds)) {
    profiles.set(userId, {
      id: `profile-${userId}`,
      userId,
      diet: null,
      allergens: options.profileAllergens ?? [],
      city: "Hyderabad",
      latitude: null,
      longitude: null,
      budget: options.budget ?? null,
      address: "8-5-141 Durganagar",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
  }
  const carts = new Map<string, Query>();
  for (const [index, userId] of Object.values(userIds).entries()) {
    const cartId = `cart-${index}`;
    const ownerCart = userId === userIds.owner;
    carts.set(userId, {
      id: cartId,
      userId,
      restaurantId: ownerCart ? restaurant.id : null,
      version: ownerCart ? 1 : 0,
      restaurant: ownerCart ? restaurant : null,
      items: ownerCart ? [{
        id: "cart-item-1",
        cartId,
        dishId: dish.id,
        quantity: 1,
        notes: null,
        dish,
      }] : [],
    });
  }

  const state: MemoryState = { profiles, carts, confirmations: [], orders: [], restaurant };
  const findCart = (where: Query) =>
    [...state.carts.values()].find((cart) =>
      (where.id === undefined || cart.id === where.id) &&
      (where.userId === undefined || cart.userId === where.userId),
    );
  const matchesConfirmation = (confirmation: Query, where: Query) => {
    if (where.id !== undefined && confirmation.id !== where.id) return false;
    if (where.userId !== undefined && confirmation.userId !== where.userId) return false;
    if (where.usedAt === null && confirmation.usedAt !== null) return false;
    if (where.invalidatedAt === null && confirmation.invalidatedAt !== null) return false;
    if (where.expiresAt?.gt && confirmation.expiresAt <= where.expiresAt.gt) return false;
    return true;
  };

  const tx = {
    $queryRaw: async () => [],
    cart: {
      upsert: async ({ where, create }: Query) => {
        let cart = findCart(where);
        if (!cart) {
          cart = {
            id: `cart-${randomUUID()}`,
            userId: create.userId,
            restaurantId: null,
            version: 0,
            restaurant: null,
            items: [],
          };
          state.carts.set(cart.userId, cart);
        }
        return { id: cart.id };
      },
      findUniqueOrThrow: async ({ where }: Query) => {
        const cart = findCart(where);
        if (!cart) throw new Error("Cart not found.");
        return cart;
      },
      update: async ({ where, data }: Query) => {
        const cart = findCart(where);
        if (!cart) throw new Error("Cart not found.");
        if (data.restaurantId !== undefined) {
          cart.restaurantId = data.restaurantId;
          cart.restaurant = data.restaurantId ? state.restaurant : null;
        }
        if (data.version?.increment) cart.version += data.version.increment;
        return cart;
      },
    },
    profile: {
      findUnique: async ({ where }: Query) => state.profiles.get(where.userId) ?? null,
      update: async ({ where, data }: Query) => {
        const profile = state.profiles.get(where.userId);
        if (!profile) throw new Error("Profile not found.");
        Object.assign(profile, data, { updatedAt: new Date() });
        return profile;
      },
    },
    confirmation: {
      create: async ({ data }: Query) => {
        const created = {
          id: randomUUID(),
          ...data,
          usedAt: null,
          invalidatedAt: null,
          budgetAcknowledged: false,
        };
        state.confirmations.push(created);
        return { id: created.id, expiresAt: created.expiresAt };
      },
      findFirst: async ({ where }: Query) =>
        state.confirmations.find((item) => matchesConfirmation(item, where)) ?? null,
      updateMany: async ({ where, data }: Query) => {
        const matches = state.confirmations.filter((item) => matchesConfirmation(item, where));
        for (const item of matches) Object.assign(item, data);
        return { count: matches.length };
      },
    },
    cartItem: {
      deleteMany: async ({ where }: Query) => {
        const cart = [...state.carts.values()].find((item) => item.id === where.cartId);
        if (!cart) return { count: 0 };
        const before = cart.items.length;
        cart.items = where.dishId
          ? cart.items.filter((item: Query) => item.dishId !== where.dishId)
          : [];
        return { count: before - cart.items.length };
      },
    },
    order: {
      create: async ({ data }: Query) => {
        const placedAt = new Date();
        const order = {
          id: randomUUID(),
          userId: data.userId,
          restaurantId: data.restaurantId,
          confirmationId: data.confirmationId,
          idempotencyKey: data.idempotencyKey,
          status: data.status,
          snapshot: data.snapshot,
          total: data.total,
          address: data.address,
          paymentMethod: data.paymentMethod,
          placedAt,
          restaurant: state.restaurant,
          events: [{ status: data.events.create.status, createdAt: placedAt }],
        };
        state.orders.push(order);
        return order;
      },
    },
  };

  let transactionTail = Promise.resolve();
  const prisma = {
    apiToken: {
      findUnique: async ({ where }: Query) => {
        const userId = tokens.get(where.tokenHash);
        if (!userId) return null;
        return {
          id: `token-${userId}`,
          userId,
          expiresAt: new Date(Date.now() + 60_000),
          revokedAt: null,
          user: { profile: profiles.get(userId) ?? null },
        };
      },
    },
    restaurant: {
      findUnique: async ({ where }: Query) => where.id === restaurant.id ? restaurant : null,
    },
    dish: {
      findMany: async ({ where }: Query) =>
        where.restaurantId === restaurant.id ? [dish] : [],
    },
    $transaction: async (run: (transaction: typeof tx) => Promise<unknown>) => {
      let release!: () => void;
      const previous = transactionTail;
      transactionTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await run(tx);
      } finally {
        release();
      }
    },
  };

  const app = createApiApp({ prisma: prisma as unknown as PrismaClient });
  return { app, state, userIds };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function previewOrder(app: ReturnType<typeof createOrderFixture>["app"], token = "owner-token") {
  return app.inject({
    method: "POST",
    url: "/api/orders/preview",
    headers: { authorization: `Bearer ${token}` },
    payload: { address: "8-5-141 Durganagar", payment_method: "cash" },
  });
}

async function placeOrder(
  app: ReturnType<typeof createOrderFixture>["app"],
  confirmationId: string,
  token = "owner-token",
  ackOverBudget = false,
) {
  return app.inject({
    method: "POST",
    url: "/api/orders/place",
    headers: { authorization: `Bearer ${token}` },
    payload: { confirmation_id: confirmationId, ack_over_budget: ackOverBudget },
  });
}

test("order preview confirmation is owned, expires, snapshots state, and is single-use", async () => {
  const fixture = createOrderFixture();
  const { app, state } = fixture;
  try {
    const preview = await previewOrder(app);
    assert.equal(preview.statusCode, 200);
    const confirmationId = preview.json().confirmation_id as string;
    assert.ok(confirmationId);

    const crossUser = await placeOrder(app, confirmationId, "other-token");
    assert.equal(crossUser.statusCode, 404);
    assert.equal(crossUser.json().error.code, "CONFIRMATION_NOT_FOUND");
    assert.equal(state.orders.length, 0);

    const placed = await placeOrder(app, confirmationId);
    assert.equal(placed.statusCode, 201);
    assert.equal(state.orders.length, 1);
    const replay = await placeOrder(app, confirmationId);
    assert.equal(replay.statusCode, 409);
    assert.equal(replay.json().error.code, "CONFIRMATION_ALREADY_USED");
    assert.equal(state.orders.length, 1);
  } finally {
    await app.close();
  }
});

test("expired and stale cart/profile confirmations are rejected", async () => {
  for (const staleCase of ["expired", "cart", "profile"] as const) {
    const { app, state } = createOrderFixture();
    try {
      const preview = await previewOrder(app);
      const confirmationId = preview.json().confirmation_id as string;
      const confirmation = state.confirmations[0]!;
      if (staleCase === "expired") confirmation.expiresAt = new Date(Date.now() - 1);
      if (staleCase === "cart") state.carts.get("user-owner")!.version += 1;
      if (staleCase === "profile") {
        state.profiles.get("user-owner")!.budget = 400;
      }

      const result = await placeOrder(app, confirmationId);
      assert.equal(result.statusCode, 409, staleCase);
      assert.equal(
        result.json().error.code,
        staleCase === "expired"
          ? "CONFIRMATION_EXPIRED"
          : staleCase === "cart"
            ? "CART_CHANGED"
            : "PROFILE_CHANGED",
      );
      assert.equal(state.orders.length, 0);
    } finally {
      await app.close();
    }
  }
});

test("cart and profile mutations invalidate outstanding confirmations", async () => {
  const cartMutation = createOrderFixture();
  try {
    const preview = await previewOrder(cartMutation.app);
    const confirmationId = preview.json().confirmation_id as string;
    const cleared = await cartMutation.app.inject({
      method: "DELETE",
      url: "/api/cart",
      headers: { authorization: "Bearer owner-token" },
    });
    assert.equal(cleared.statusCode, 200);
    assert.ok(cartMutation.state.confirmations[0]!.invalidatedAt);
    const result = await placeOrder(cartMutation.app, confirmationId);
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, "CONFIRMATION_EXPIRED");
    assert.equal(cartMutation.state.orders.length, 0);
  } finally {
    await cartMutation.app.close();
  }

  const profileMutation = createOrderFixture();
  try {
    const preview = await previewOrder(profileMutation.app);
    const confirmationId = preview.json().confirmation_id as string;
    const updated = await profileMutation.app.inject({
      method: "PATCH",
      url: "/api/profile",
      headers: { authorization: "Bearer owner-token" },
      payload: { budget: 1200 },
    });
    assert.equal(updated.statusCode, 200);
    assert.ok(profileMutation.state.confirmations[0]!.invalidatedAt);
    const result = await placeOrder(profileMutation.app, confirmationId);
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, "CONFIRMATION_EXPIRED");
    assert.equal(profileMutation.state.orders.length, 0);
  } finally {
    await profileMutation.app.close();
  }
});

test("closed restaurant and undisclosed budget overages block order placement", async () => {
  const closed = createOrderFixture();
  try {
    const preview = await previewOrder(closed.app);
    closed.state.restaurant.isOpen = false;
    const result = await placeOrder(closed.app, preview.json().confirmation_id as string);
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().error.code, "RESTAURANT_CLOSED");
    assert.equal(closed.state.orders.length, 0);
  } finally {
    await closed.app.close();
  }

  const overBudget = createOrderFixture({ price: 2050, budget: 2300 });
  try {
    const preview = await overBudget.app.inject({
      method: "POST",
      url: "/api/orders/preview",
      headers: { authorization: "Bearer owner-token" },
      payload: {
        address: "8-5-141 Durganagar",
        payment_method: "cash",
        budget_limit: 2100,
      },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().requires_budget_ack, true);
    assert.deepEqual(preview.json().overages, [
      { source: "order_threshold", limit: 2000, over_by: 153 },
      { source: "request_budget", limit: 2100, over_by: 53 },
    ]);

    const confirmationId = preview.json().confirmation_id as string;
    const denied = await placeOrder(overBudget.app, confirmationId);
    assert.equal(denied.statusCode, 409);
    assert.equal(denied.json().error.code, "BUDGET_ACK_REQUIRED");
    const acknowledged = await placeOrder(overBudget.app, confirmationId, "owner-token", true);
    assert.equal(acknowledged.statusCode, 201);
  } finally {
    await overBudget.app.close();
  }
});

test("concurrent placement of the same confirmation creates exactly one order", async () => {
  const { app, state } = createOrderFixture();
  try {
    const preview = await previewOrder(app);
    const confirmationId = preview.json().confirmation_id as string;
    const results = await Promise.all([
      placeOrder(app, confirmationId),
      placeOrder(app, confirmationId),
    ]);

    assert.deepEqual(results.map(({ statusCode }) => statusCode).sort(), [201, 409]);
    assert.equal(state.orders.length, 1);
  } finally {
    await app.close();
  }
});

test("menu identifies matching dishes withheld for missing allergen data without calling them safe", async () => {
  const { app } = createOrderFixture({
    dishName: "Medu Vada",
    dishAllergens: [],
    profileAllergens: ["peanut"],
  });
  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/restaurants/R001/menu?query=Medu%20Vada",
      headers: { authorization: "Bearer owner-token" },
    });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().dishes, []);
    assert.equal(response.json().filtered.dietaryOrAllergen, 1);
    assert.deepEqual(response.json().unverified_allergen_matches, [{
      id: "D0001",
      name: "Medu Vada",
      status: "excluded_allergen_information_unavailable",
    }]);
  } finally {
    await app.close();
  }

  const noAllergenRestriction = createOrderFixture({
    dishName: "Medu Vada",
    dishAllergens: [],
  });
  try {
    const response = await noAllergenRestriction.app.inject({
      method: "GET",
      url: "/api/restaurants/R001/menu?query=Medu%20Vada",
      headers: { authorization: "Bearer owner-token" },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.json().dishes[0].name, "Medu Vada");
    assert.equal(response.json().dishes[0].allergen_information_status, "unknown");
    assert.equal(response.json().unverified_allergen_matches, undefined);
  } finally {
    await noAllergenRestriction.app.close();
  }
});
