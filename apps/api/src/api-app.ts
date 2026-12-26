import "dotenv/config";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import argon2 from "argon2";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { createHash, randomBytes } from "node:crypto";
import {
  OrderStatus,
  Prisma,
  PrismaClient,
  type Dish as DbDish,
  type Order as DbOrder,
  type Profile as DbProfile,
  type Restaurant as DbRestaurant,
} from "@prisma/client";
import {
  cartEtaMinutes,
  calculatePrice,
  filterMenu,
  hasCompleteAllergenMetadata,
  isDishEligible,
  sanitizeCatalogText,
  searchRestaurants,
  type CartLine,
  type Coordinates,
  type Diet,
  type Dish,
  type Restaurant,
  type SearchFilters,
  type UserPreferences,
} from "@twiggy-genie/core";
import { z, ZodError } from "zod";
import {
  createMcpRequestServer,
  type McpDispatchResult,
  type McpHttpMethod,
} from "./mcp.js";
import { AgentError, chatRequestSchema, resolveMcpBaseUrl, runAgentTurn } from "./agent.js";
import {
  buildContextualSuggestions,
  buildPreferenceMemory,
  fetchCityWeather,
  getTimeOfDayContext,
} from "./features.js";

const SESSION_COOKIE = "twiggy_session";
const dietSchema = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
const citySchema = z.enum(["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"]);
const allergensSchema = z.array(z.string().trim().min(1).max(64)).max(32);
const emailSchema = z.string().trim().email().max(254).transform((email) => email.toLowerCase());
const passwordSchema = z.string().min(12).max(128);
const numericQuery = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/).transform(Number);
const integerQuery = z.string().regex(/^[1-9]\d*$/).transform(Number);
const nonNegativeIntegerQuery = z.string().regex(/^(?:0|[1-9]\d*)$/).transform(Number);
const boolQuery = z.enum(["true", "false"]).transform((value) => value === "true");

const signupSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
}).strict();

const evaluationSchema = z.object({
  diet: dietSchema.optional(),
  allergens: allergensSchema.optional().default([]),
  city: citySchema.optional(),
  budget: z.number().finite().min(0).optional(),
}).strict();

const profilePatchSchema = z.object({
  diet: dietSchema.nullable().optional(),
  allergens: allergensSchema.optional(),
  city: citySchema.nullable().optional(),
  latitude: z.number().finite().min(-90).max(90).nullable().optional(),
  longitude: z.number().finite().min(-180).max(180).nullable().optional(),
  budget: z.number().finite().min(0).nullable().optional(),
  address: z.string().trim().min(1).max(500).nullable().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "Provide at least one profile field.");

const searchQuerySchema = z.object({
  city: z.string().trim().min(1).max(64).optional(),
  cuisine: z.string().trim().min(1).max(64).optional(),
  query: z.string().trim().min(1).max(128).optional(),
  diet: dietSchema.optional(),
  veg_only: boolQuery.optional(),
  max_price: numericQuery.optional(),
  min_rating: numericQuery.pipe(z.number().min(0).max(5)).optional(),
  max_eta_min: nonNegativeIntegerQuery.optional(),
  include_closed: boolQuery.optional(),
  limit: integerQuery.optional(),
}).strict();

const menuQuerySchema = z.object({
  diet: dietSchema.optional(),
  exclude_allergens: z.string().optional(),
  max_price: numericQuery.optional(),
  max_spice: nonNegativeIntegerQuery.pipe(z.number().max(5)).optional(),
  query: z.string().trim().min(1).max(128).optional(),
  include_unavailable: boolQuery.optional(),
}).strict();

const cartItemSchema = z.object({
  restaurant_id: z.string().regex(/^R\d{3}$/),
  dish_id: z.string().regex(/^D\d{4}$/),
  quantity: z.number().int().min(0).max(20),
  replace: z.boolean().optional().default(false),
  clear_existing: z.boolean().optional().default(false),
  notes: z.string().trim().max(250).optional(),
}).strict();

const previewOrderSchema = z.object({
  address: z.string().trim().min(1).max(500).optional(),
  payment_method: z.enum(["cash", "upi", "card"]).default("cash"),
  budget_limit: z.number().finite().min(0).optional(),
}).strict();

const placeOrderSchema = z.object({
  confirmation_id: z.string().uuid(),
  ack_over_budget: z.boolean().optional().default(false),
}).strict();

const groupItemSchema = z.object({
  restaurant_id: z.string().regex(/^R\d{3}$/),
  dish_id: z.string().regex(/^D\d{4}$/),
  quantity: z.number().int().min(1).max(20),
  participant_name: z.string().trim().min(1).max(60),
  notes: z.string().trim().max(160).optional(),
}).strict();

const suggestionsQuerySchema = z.object({
  city: z.string().trim().min(1).max(64).optional(),
  limit: integerQuery.optional(),
}).strict();

const ORDER_STEPS: ReadonlyArray<{ status: OrderStatus; afterSeconds: number }> = [
  { status: OrderStatus.PLACED, afterSeconds: 0 },
  { status: OrderStatus.ACCEPTED, afterSeconds: 10 },
  { status: OrderStatus.PREPARING, afterSeconds: 30 },
  { status: OrderStatus.OUT_FOR_DELIVERY, afterSeconds: 60 },
  { status: OrderStatus.DELIVERED, afterSeconds: 120 },
];

const cartInclude = {
  restaurant: true,
  items: { include: { dish: true } },
} satisfies Prisma.CartInclude;
type CartRecord = Prisma.CartGetPayload<{ include: typeof cartInclude }>;
type OrderRecord = Prisma.OrderGetPayload<{
  include: { restaurant: true; events: { orderBy: { createdAt: "asc" } } };
}>;

interface ProfileSnapshot {
  userId: string;
  profileId: string;
  diet: string | null;
  allergens: Prisma.JsonValue;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  budget: number | null;
  profileUpdatedAt: string;
  deliveryAddress: string;
  paymentMethod: "cash" | "upi" | "card";
  explicitBudget: number | null;
}


class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiOptions {
  prisma?: PrismaClient;
  fastify?: FastifyInstance;
}

export async function retrySerializableTransaction<T>(
  run: () => Promise<T>,
  onRetry?: (attempt: number) => void,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== "P2034" ||
        attempt >= 2
      ) {
        throw error;
      }
      onRetry?.(attempt + 1);
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

function safeErrorLogMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Non-Error value thrown.";
  return error.message
    .replace(/(?:postgres(?:ql)?|mysql):\/\/[^\s"'<>]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/((?:password|secret|token|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .slice(0, 512);
}

function runSerializableTransaction<T>(
  prisma: PrismaClient,
  request: FastifyRequest | undefined,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return retrySerializableTransaction(
    () => prisma.$transaction(operation, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
    }),
    request
      ? (attempt) => request.log.warn(
        { attempt, prismaCode: "P2034" },
        "Retrying serializable transaction after write conflict",
      )
      : undefined,
  );
}

interface AuthenticatedUser {
  id: string;
  tokenId: string;
  profile: DbProfile | null;
}

export const apiFastifyOptions = {
  bodyLimit: 1024 * 1024,
  logger: {
    redact: {
      paths: ["req.headers.authorization", "req.headers.cookie", "res.headers['set-cookie']"],
      censor: "[REDACTED]",
    },
  },
};

export function createApiApp(options: ApiOptions = {}): FastifyInstance {
  const prisma = options.prisma ?? new PrismaClient();
  const ttlSeconds = parseTtl(process.env.TOKEN_TTL_SECONDS);
  const app = options.fastify ?? Fastify(apiFastifyOptions);
  app.register(cookie);
  app.register(cors, {
    origin: getAllowedWebOrigins(),
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE"],
  });
  app.register(rateLimit, { global: true, max: 120, timeWindow: "1 minute" });
  app.addHook("onClose", async () => {
    if (!options.prisma) await prisma.$disconnect();
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({
        error: { code: error.code, message: error.message, details: error.details },
      });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: "INVALID_INPUT",
          message: "Request validation failed.",
          details: { issues: error.issues.map(({ path, message }) => ({ path, message })) },
        },
      });
    }
    if (
      error instanceof Error &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode < 500
    ) {
      return reply.code(error.statusCode).send({
        error: {
          code: "code" in error && typeof error.code === "string" ? error.code : "REQUEST_ERROR",
          message: error.message,
          details: {},
        },
      });
    }
    const errorCode =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    request.log.error({
      errorType: error instanceof Error ? error.name : "UnknownError",
      ...(errorCode ? { errorCode } : {}),
      errorMessage: safeErrorLogMessage(error),
    }, "Unhandled API request error");
    return reply.code(500).send({
      error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred.", details: {} },
    });
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.post("/api/auth/signup", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const body = signupSchema.parse(request.body);
    const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id });
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: body.email,
          passwordHash,
          profile: { create: { allergens: [] } },
          cart: { create: {} },
        },
        select: { id: true },
      });
      return { id: created.id, ...(await issueToken(tx, created.id, false, ttlSeconds)) };
    }).catch((error: unknown) => {
      if (isUniqueConstraintError(error)) {
        throw new ApiError(409, "EMAIL_IN_USE", "An account with that email already exists.");
      }
      throw error;
    });
    setSessionCookie(reply, user.token, user.expiresAt, isProduction());
    return reply.code(201).send({ user: { id: user.id, email: body.email }, token: user.token });
  });

  app.post("/api/auth/login", {
    config: { rateLimit: { max: 8, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const body = signupSchema.parse(request.body);
    const user = await prisma.user.findUnique({ where: { email: body.email } });
    if (!user?.passwordHash || !(await argon2.verify(user.passwordHash, body.password))) {
      throw new ApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    }
    const session = await issueToken(prisma, user.id, false, ttlSeconds);
    setSessionCookie(reply, session.token, session.expiresAt, isProduction());
    return { user: { id: user.id, email: user.email }, token: session.token };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const user = await requireUser(request, prisma);
    await prisma.apiToken.update({ where: { id: user.tokenId }, data: { revokedAt: new Date() } });
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return reply.code(204).send();
  });

  app.get("/api/auth/me", async (request) => {
    const user = await requireUser(request, prisma);
    const account = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { id: true, email: true, isEvaluation: true, profile: true },
    });
    return { user: account };
  });

  app.post("/api/eval/token", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const input = evaluationSchema.parse(request.body);
    if (!isEvaluationEnvironmentSafe()) {
      throw new ApiError(
        403,
        "EVALUATION_DISABLED",
        "Evaluation accounts are available only with a non-production local database.",
      );
    }
    const session = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          isEvaluation: true,
          profile: {
            create: {
              ...(input.diet ? { diet: input.diet } : {}),
              allergens: input.allergens as Prisma.InputJsonValue,
              ...(input.city ? { city: input.city } : {}),
              ...(input.budget !== undefined ? { budget: input.budget } : {}),
            },
          },
          cart: { create: {} },
        },
        select: { id: true },
      });
      return { userId: user.id, ...(await issueToken(tx, user.id, true, ttlSeconds)) };
    });
    setSessionCookie(reply, session.token, session.expiresAt, isProduction());
    return reply.code(201).send({ token: session.token, expires_at: session.expiresAt.toISOString() });
  });

  app.get("/api/profile", async (request) => {
    const user = await requireUser(request, prisma);
    return { profile: user.profile };
  });

  app.get("/api/profile/memory", async (request) => {
    const user = await requireUser(request, prisma);
    const orders = await prisma.order.findMany({
      where: { userId: user.id },
      orderBy: { placedAt: "desc" },
      take: 30,
      include: { restaurant: { select: { name: true, cuisine: true, city: true } } },
    });
    const memory = buildPreferenceMemory(
      orders.map((order) => ({
        id: order.id,
        restaurantId: order.restaurantId,
        restaurantName: order.restaurant.name,
        cuisine: order.restaurant.cuisine,
        city: order.restaurant.city,
        status: order.status,
        placedAt: order.placedAt,
        snapshot: order.snapshot,
      })),
    );
    return { memory };
  });

  app.get("/api/suggestions", async (request) => {
    const user = await requireUser(request, prisma);
    const query = suggestionsQuerySchema.parse(request.query);
    const preferences = profilePreferences(user.profile);
    const city = query.city ?? preferences.city;
    const [dbRestaurants, dbDishes, weather] = await Promise.all([
      prisma.restaurant.findMany({ where: { isOpen: true } }),
      prisma.dish.findMany({ where: { available: true } }),
      fetchCityWeather(city, preferences.coordinates),
    ]);
    const timeContext = getTimeOfDayContext();
    const suggestions = buildContextualSuggestions({
      restaurants: dbRestaurants.map(toCoreRestaurant),
      dishes: dbDishes.map(toCoreDish),
      preferences,
      ...(city ? { city } : {}),
      budget: user.profile?.budget ?? null,
      timeContext,
      weather,
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return {
      meal_slot: timeContext.slot,
      time_label: timeContext.label,
      headline: timeContext.headline,
      weather,
      city: city ?? null,
      suggestions,
    };
  });

  app.post("/api/group/invites", async (request, reply) => {
    const user = await requireUser(request, prisma);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000);
    const invite = await prisma.$transaction(async (tx) => {
      const cart = await tx.cart.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
        select: { id: true },
      });
      return tx.groupInvite.create({
        data: {
          cartId: cart.id,
          ownerUserId: user.id,
          tokenHash: hashToken(token),
          canViewMenu: true,
          canViewCart: true,
          canAddItems: true,
          expiresAt,
        },
        select: { id: true, expiresAt: true },
      });
    });
    return reply.code(201).send({
      invite_id: invite.id,
      token,
      expires_at: invite.expiresAt.toISOString(),
      share_path: `/?group=${encodeURIComponent(token)}`,
    });
  });

  app.get("/api/group/invites", async (request) => {
    const user = await requireUser(request, prisma);
    const invites = await prisma.groupInvite.findMany({
      where: {
        ownerUserId: user.id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        expiresAt: true,
        createdAt: true,
        canViewMenu: true,
        canViewCart: true,
        canAddItems: true,
      },
    });
    return {
      invites: invites.map((invite) => ({
        id: invite.id,
        expires_at: invite.expiresAt.toISOString(),
        created_at: invite.createdAt.toISOString(),
      })),
    };
  });

  app.delete<{ Params: { id: string } }>("/api/group/invites/:id", async (request, reply) => {
    const user = await requireUser(request, prisma);
    const params = z.object({ id: z.string().uuid() }).parse(request.params);
    const updated = await prisma.groupInvite.updateMany({
      where: { id: params.id, ownerUserId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (updated.count === 0) {
      throw new ApiError(404, "GROUP_INVITE_NOT_FOUND", "Group invite was not found.");
    }
    return reply.code(204).send();
  });

  app.get<{ Params: { token: string } }>("/api/group/:token", async (request) => {
    const rawToken = request.params.token.trim();
    if (!rawToken || rawToken.length < 16) {
      throw new ApiError(404, "GROUP_INVITE_INVALID", "This group invite link is invalid or expired.");
    }
    const invite = await prisma.groupInvite.findUnique({
      where: { tokenHash: hashToken(rawToken) },
      include: {
        owner: { select: { profile: true } },
        cart: { include: cartInclude },
      },
    });
    if (!invite || invite.revokedAt || invite.expiresAt <= new Date()) {
      throw new ApiError(404, "GROUP_INVITE_INVALID", "This group invite link is invalid or expired.");
    }
    const ownerPreferences = profilePreferences(invite.owner.profile);
    const cartRestaurantId = invite.cart.restaurantId;
    let menu: Array<ReturnType<typeof dishResponse> & { allergen_information_status: "provided" | "unknown" }> = [];
    let openRestaurants: ReturnType<typeof restaurantResponse>[] = [];

    if (cartRestaurantId) {
      const dishes = (await prisma.dish.findMany({ where: { restaurantId: cartRestaurantId } })).map(toCoreDish);
      menu = filterMenu(dishes, {
        ...(ownerPreferences.diet ? { diet: ownerPreferences.diet } : {}),
        excludeAllergens: ownerPreferences.allergens ?? [],
      }).dishes.map((dish) => ({
        ...dishResponse(dish),
        allergen_information_status: hasCompleteAllergenMetadata(dish.allergens)
          ? "provided"
          : "unknown",
      }));
    } else {
      const restaurants = await prisma.restaurant.findMany({
        where: {
          isOpen: true,
          ...(ownerPreferences.city ? { city: ownerPreferences.city } : {}),
        },
        orderBy: { rating: "desc" },
        take: 12,
      });
      openRestaurants = restaurants.map((r) => restaurantResponse(toCoreRestaurant(r)));
    }

    return {
      invite_id: invite.id,
      expires_at: invite.expiresAt.toISOString(),
      can_add_items: invite.canAddItems,
      host_restrictions: {
        diet: ownerPreferences.diet ?? null,
        allergen_count: ownerPreferences.allergens?.length ?? 0,
        city: ownerPreferences.city ?? null,
      },
      cart: serializeCart(invite.cart, ownerPreferences),
      menu,
      open_restaurants: openRestaurants,
    };
  });

  app.post<{ Params: { token: string } }>("/api/group/:token/items", async (request) => {
    const rawToken = request.params.token.trim();
    if (!rawToken || rawToken.length < 16) {
      throw new ApiError(404, "GROUP_INVITE_INVALID", "This group invite link is invalid or expired.");
    }
    const input = groupItemSchema.parse(request.body);
    const invite = await prisma.groupInvite.findUnique({
      where: { tokenHash: hashToken(rawToken) },
      include: { owner: { select: { profile: true } } },
    });
    if (!invite || invite.revokedAt || invite.expiresAt <= new Date()) {
      throw new ApiError(404, "GROUP_INVITE_INVALID", "This group invite link is invalid or expired.");
    }
    if (!invite.canAddItems) {
      throw new ApiError(403, "GROUP_ADD_DISABLED", "This invite does not allow adding items.");
    }
    const dish = await prisma.dish.findUnique({ where: { id: input.dish_id } });
    if (!dish || dish.restaurantId !== input.restaurant_id) {
      throw new ApiError(404, "DISH_NOT_FOUND", "Dish was not found in the selected restaurant.");
    }
    const restaurant = await prisma.restaurant.findUnique({ where: { id: input.restaurant_id } });
    if (!restaurant) throw new ApiError(404, "RESTAURANT_NOT_FOUND", "Restaurant was not found.");
    if (!restaurant.isOpen) {
      throw new ApiError(409, "RESTAURANT_CLOSED", "This restaurant is closed and cannot accept orders.");
    }
    const ownerPreferences = profilePreferences(invite.owner.profile);
    if (!isDishEligibleForProfile(toCoreDish(dish), ownerPreferences)) {
      throw new ApiError(
        409,
        "DISH_RESTRICTED",
        "This dish conflicts with the host's dietary or allergen restrictions.",
      );
    }
    const safeName = sanitizeCatalogText(input.participant_name, 60);
    const safeNotes = input.notes ? sanitizeCatalogText(input.notes, 160) : "";
    const noteText = safeNotes ? `Added by ${safeName}: ${safeNotes}` : `Added by ${safeName}`;

    const updatedCart = await runSerializableTransaction(prisma, request, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${invite.cartId}::uuid FOR UPDATE`;
      const cart = await tx.cart.findUniqueOrThrow({
        where: { id: invite.cartId },
        include: cartInclude,
      });
      if (
        cart.restaurantId !== null &&
        cart.restaurantId !== input.restaurant_id &&
        cart.items.length > 0
      ) {
        throw new ApiError(
          409,
          "CART_RESTAURANT_MISMATCH",
          "The group cart already has items from another restaurant.",
        );
      }
      const existing = cart.items.find((item) => item.dishId === dish.id);
      const nextQuantity = (existing?.quantity ?? 0) + input.quantity;
      if (nextQuantity > 20) {
        throw new ApiError(400, "INVALID_QUANTITY", "Cart quantity cannot exceed 20.");
      }
      if (!existing && cart.items.length >= 30) {
        throw new ApiError(409, "CART_ITEM_LIMIT", "A cart may contain at most 30 distinct dishes.");
      }
      await tx.cartItem.upsert({
        where: { cartId_dishId: { cartId: cart.id, dishId: dish.id } },
        create: {
          cartId: cart.id,
          dishId: dish.id,
          quantity: nextQuantity,
          notes: noteText,
        },
        update: {
          quantity: nextQuantity,
          notes: existing?.notes ? `${existing.notes} | ${noteText}`.slice(0, 250) : noteText,
        },
      });
      await tx.cart.update({
        where: { id: cart.id },
        data: { restaurantId: input.restaurant_id, version: { increment: 1 } },
      });
      await invalidateConfirmations(tx, invite.ownerUserId);
      return tx.cart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
    });

    return { cart: serializeCart(updatedCart, ownerPreferences) };
  });

  app.patch("/api/profile", async (request) => {
    const user = await requireUser(request, prisma);
    const patch = profilePatchSchema.parse(request.body);
    const data: Prisma.ProfileUpdateInput = {
      ...(patch.diet !== undefined ? { diet: patch.diet } : {}),
      ...(patch.allergens !== undefined ? { allergens: patch.allergens as Prisma.InputJsonValue } : {}),
      ...(patch.city !== undefined ? { city: patch.city } : {}),
      ...(patch.latitude !== undefined ? { latitude: patch.latitude } : {}),
      ...(patch.longitude !== undefined ? { longitude: patch.longitude } : {}),
      ...(patch.budget !== undefined ? { budget: patch.budget } : {}),
      ...(patch.address !== undefined ? { address: patch.address } : {}),
    };
    const profile = await prisma.$transaction(async (tx) => {
      const updated = await tx.profile.update({ where: { userId: user.id }, data });
      await tx.confirmation.updateMany({
        where: { userId: user.id, usedAt: null, invalidatedAt: null },
        data: { invalidatedAt: new Date() },
      });
      return updated;
    });
    return { profile };
  });

  app.get("/api/cart", async (request) => {
    const user = await requireUser(request, prisma);
    const cart = await prisma.cart.findUnique({
      where: { userId: user.id },
      include: cartInclude,
    });
    return { cart: serializeCart(cart, profilePreferences(user.profile)) };
  });

  app.post("/api/cart/items", async (request) => {
    const user = await requireUser(request, prisma);
    const input = cartItemSchema.parse(request.body);
    const dish = await prisma.dish.findUnique({ where: { id: input.dish_id } });
    if (!dish || dish.restaurantId !== input.restaurant_id) {
      throw new ApiError(404, "DISH_NOT_FOUND", "Dish was not found in the selected restaurant.");
    }
    const restaurant = await prisma.restaurant.findUnique({ where: { id: input.restaurant_id } });
    if (!restaurant) throw new ApiError(404, "RESTAURANT_NOT_FOUND", "Restaurant was not found.");
    if (!restaurant.isOpen) {
      throw new ApiError(409, "RESTAURANT_CLOSED", "This restaurant is closed and cannot accept orders.");
    }
    const coreDish = toCoreDish(dish);
    const preferences = profilePreferences(user.profile);
    if (!isDishEligibleForProfile(coreDish, preferences)) {
      throw new ApiError(409, "DISH_RESTRICTED", "This dish conflicts with the profile's dietary or allergen restrictions.");
    }

    const updatedCart = await runSerializableTransaction(prisma, request, async (tx) => {
      const base = await tx.cart.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
        select: { id: true },
      });
      await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${base.id}::uuid FOR UPDATE`;
      const cart = await tx.cart.findUniqueOrThrow({
        where: { id: base.id },
        include: cartInclude,
      });
      const switchingRestaurant =
        cart.restaurantId !== null &&
        cart.restaurantId !== input.restaurant_id &&
        cart.items.length > 0;
      if (switchingRestaurant && !input.clear_existing) {
        throw new ApiError(
          409,
          "CART_RESTAURANT_MISMATCH",
          "Your cart contains items from another restaurant. Confirm before clearing it.",
          { current_restaurant_id: cart.restaurantId, requested_restaurant_id: input.restaurant_id },
        );
      }

      if (switchingRestaurant && input.clear_existing) {
        await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      }
      const existing = switchingRestaurant ? undefined : cart.items.find((item) => item.dishId === dish.id);
      const nextQuantity = input.quantity === 0
        ? 0
        : input.replace
          ? input.quantity
          : (existing?.quantity ?? 0) + input.quantity;
      if (nextQuantity > 20) {
        throw new ApiError(400, "INVALID_QUANTITY", "Cart quantity cannot exceed 20.", { max_quantity: 20 });
      }
      if (nextQuantity === 0) {
        if (existing) await tx.cartItem.delete({ where: { id: existing.id } });
      } else {
        const distinctItems = switchingRestaurant ? 0 : cart.items.length;
        if (!existing && distinctItems >= 30) {
          throw new ApiError(409, "CART_ITEM_LIMIT", "A cart may contain at most 30 distinct dishes.");
        }
        await tx.cartItem.upsert({
          where: { cartId_dishId: { cartId: cart.id, dishId: dish.id } },
          create: {
            cartId: cart.id,
            dishId: dish.id,
            quantity: nextQuantity,
            ...(input.notes !== undefined ? { notes: input.notes } : {}),
          },
          update: {
            quantity: nextQuantity,
            ...(input.notes !== undefined ? { notes: input.notes } : {}),
          },
        });
      }
      const remaining = await tx.cartItem.count({ where: { cartId: cart.id } });
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          restaurantId: remaining > 0 ? input.restaurant_id : null,
          version: { increment: 1 },
        },
      });
      await invalidateConfirmations(tx, user.id);
      return tx.cart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
    });
    return { cart: serializeCart(updatedCart, preferences) };
  });

  app.delete("/api/cart/items/:dishId", async (request) => {
    const user = await requireUser(request, prisma);
    const params = z.object({ dishId: z.string().regex(/^D\d{4}$/) }).parse(request.params);
    const updatedCart = await runSerializableTransaction(prisma, request, async (tx) => {
      const cart = await tx.cart.findUnique({ where: { userId: user.id } });
      if (!cart) throw new ApiError(404, "CART_NOT_FOUND", "Cart was not found.");
      await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${cart.id}::uuid FOR UPDATE`;
      await tx.cartItem.deleteMany({ where: { cartId: cart.id, dishId: params.dishId } });
      const remaining = await tx.cartItem.count({ where: { cartId: cart.id } });
      await tx.cart.update({
        where: { id: cart.id },
        data: { restaurantId: remaining ? cart.restaurantId : null, version: { increment: 1 } },
      });
      await invalidateConfirmations(tx, user.id);
      return tx.cart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
    });
    return { cart: serializeCart(updatedCart, profilePreferences(user.profile)) };
  });

  app.delete("/api/cart", async (request) => {
    const user = await requireUser(request, prisma);
    const updatedCart = await runSerializableTransaction(prisma, request, async (tx) => {
      const cart = await tx.cart.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
      });
      await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${cart.id}::uuid FOR UPDATE`;
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      const cleared = await tx.cart.update({
        where: { id: cart.id },
        data: { restaurantId: null, version: { increment: 1 } },
      });
      await invalidateConfirmations(tx, user.id);
      return tx.cart.findUniqueOrThrow({ where: { id: cleared.id }, include: cartInclude });
    });
    return { cart: serializeCart(updatedCart, profilePreferences(user.profile)) };
  });

  app.post("/api/orders/preview", async (request) => {
    const user = await requireUser(request, prisma);
    const input = previewOrderSchema.parse(request.body);
    const confirmation = await runSerializableTransaction(prisma, request, async (tx) => {
      const cart = await lockCart(tx, user.id);
      if (cart.items.length === 0 || !cart.restaurantId || !cart.restaurant) {
        throw new ApiError(409, "CART_EMPTY", "Add at least one dish before previewing an order.");
      }
      if (!cart.restaurant.isOpen) {
        throw new ApiError(409, "RESTAURANT_CLOSED", "This restaurant is closed and cannot accept orders.");
      }
      const profile = await tx.profile.findUnique({ where: { userId: user.id } });
      if (!profile) throw new ApiError(409, "PROFILE_REQUIRED", "Complete a profile before ordering.");
      const address = input.address ?? profile.address;
      if (!address) throw new ApiError(400, "ADDRESS_REQUIRED", "Provide a delivery address before ordering.");
      const lines = cart.items.map((item) => ({ dish: toCoreDish(item.dish), quantity: item.quantity }));
      validateOrderLines(lines, profilePreferences(profile), cart.restaurantId);
      const pricing = calculatePrice(lines);
      const profileBudget = profile.budget;
      const budgetLimit = minDefined(input.budget_limit, profileBudget);
      const overages = findBudgetOverages(pricing.total, input.budget_limit, profileBudget);
      const cartSnapshot = makeCartSnapshot(cart);
      const profileSnapshot = makeProfileSnapshot(
        profile,
        address,
        input.payment_method,
        input.budget_limit ?? null,
      );
      await invalidateConfirmations(tx, user.id);
      return tx.confirmation.create({
        data: {
          userId: user.id,
          cartId: cart.id,
          cartSnapshot: cartSnapshot as Prisma.InputJsonValue,
          profileSnapshot: toJsonInputObject(profileSnapshot),
          total: pricing.total,
          budgetLimit,
          overBudget: overages.length > 0,
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
        select: { id: true, expiresAt: true },
      }).then((created) => ({
        ...created,
        cart,
        lines,
        pricing,
        address,
        overages,
      }));
    });
    const preferences = profilePreferences(user.profile);
    const etaMinutes = cartEtaMinutes(
      confirmation.lines,
      toCoreRestaurant(confirmation.cart.restaurant!),
      preferences.coordinates,
    );
    return {
      confirmation_id: confirmation.id,
      expires_at: confirmation.expiresAt.toISOString(),
      restaurant: restaurantResponse(toCoreRestaurant(confirmation.cart.restaurant!)),
      items: confirmation.lines.map(({ dish, quantity }) => ({
        dish: dishResponse(dish),
        quantity,
        line_subtotal: dish.price * quantity,
      })),
      pricing: confirmation.pricing,
      delivery_address: confirmation.address,
      payment_method: input.payment_method,
      eta_estimate_minutes: etaMinutes,
      eta_is_estimate: true,
      requires_budget_ack: confirmation.overages.length > 0,
      overages: confirmation.overages,
    };
  });

  app.post("/api/orders/place", async (request, reply) => {
    const user = await requireUser(request, prisma);
    const input = placeOrderSchema.parse(request.body);
    const order = await runSerializableTransaction(prisma, request, async (tx) => {
      const cart = await lockCart(tx, user.id);
      await tx.$queryRaw`SELECT "id" FROM "Confirmation" WHERE "id" = ${input.confirmation_id}::uuid AND "userId" = ${user.id}::uuid FOR UPDATE`;
      const confirmation = await tx.confirmation.findFirst({
        where: { id: input.confirmation_id, userId: user.id },
      });
      if (!confirmation) {
        throw new ApiError(404, "CONFIRMATION_NOT_FOUND", "Confirmation was not found for this user.");
      }
      if (confirmation.usedAt) {
        throw new ApiError(409, "CONFIRMATION_ALREADY_USED", "This confirmation has already been used.");
      }
      if (confirmation.invalidatedAt || confirmation.expiresAt <= new Date()) {
        throw new ApiError(409, "CONFIRMATION_EXPIRED", "This confirmation is expired or no longer valid.");
      }
      const profile = await tx.profile.findUnique({ where: { userId: user.id } });
      if (!profile) throw new ApiError(409, "PROFILE_REQUIRED", "Complete a profile before ordering.");
      const profileSnapshot = readProfileSnapshot(confirmation.profileSnapshot);
      const currentProfileSnapshot = makeProfileSnapshot(
        profile,
        profileSnapshot.deliveryAddress,
        profileSnapshot.paymentMethod,
        profileSnapshot.explicitBudget,
      );
      if (stableStringify(currentProfileSnapshot) !== stableStringify(profileSnapshot)) {
        throw new ApiError(409, "PROFILE_CHANGED", "Profile or delivery details changed after preview; preview again.");
      }
      if (!cart.restaurant || !cart.restaurantId || !cart.restaurant.isOpen) {
        throw new ApiError(409, "RESTAURANT_CLOSED", "The selected restaurant cannot accept this order.");
      }
      const currentCartSnapshot = makeCartSnapshot(cart);
      if (stableStringify(currentCartSnapshot) !== stableStringify(confirmation.cartSnapshot)) {
        throw new ApiError(409, "CART_CHANGED", "Cart contents or prices changed after preview; preview again.");
      }
      const lines = cart.items.map((item) => ({ dish: toCoreDish(item.dish), quantity: item.quantity }));
      validateOrderLines(lines, profilePreferences(profile), cart.restaurantId);
      const pricing = calculatePrice(lines);
      if (pricing.total !== confirmation.total) {
        throw new ApiError(409, "PRICE_CHANGED", "Current prices changed after preview; preview again.");
      }
      const overages = findBudgetOverages(
        pricing.total,
        profileSnapshot.explicitBudget,
        profile.budget,
      );
      if (confirmation.overBudget !== (overages.length > 0)) {
        throw new ApiError(409, "BUDGET_CHANGED", "Budget details changed after preview; preview again.");
      }
      if (overages.length > 0 && !input.ack_over_budget) {
        throw new ApiError(
          409,
          "BUDGET_ACK_REQUIRED",
          "The total exceeds a disclosed budget and needs explicit acknowledgement.",
          { total: pricing.total, overages },
        );
      }
      const claim = await tx.confirmation.updateMany({
        where: {
          id: confirmation.id,
          userId: user.id,
          usedAt: null,
          invalidatedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: {
          usedAt: new Date(),
          ...(overages.length ? { budgetAcknowledged: true } : {}),
        },
      });
      if (claim.count !== 1) {
        throw new ApiError(409, "CONFIRMATION_ALREADY_USED", "This confirmation was consumed by another request.");
      }
      const snapshot = {
        cart: currentCartSnapshot,
        profile: currentProfileSnapshot,
        pricing,
        deliveryAddress: profileSnapshot.deliveryAddress,
        paymentMethod: profileSnapshot.paymentMethod,
      };
      const created = await tx.order.create({
        data: {
          userId: user.id,
          restaurantId: cart.restaurantId,
          confirmationId: confirmation.id,
          idempotencyKey: confirmation.id,
          snapshot: toJsonInputObject(snapshot),
          total: pricing.total,
          address: profileSnapshot.deliveryAddress,
          paymentMethod: profileSnapshot.paymentMethod,
          status: OrderStatus.PLACED,
          events: { create: { status: OrderStatus.PLACED } },
        },
        include: { restaurant: true, events: { orderBy: { createdAt: "asc" } } },
      });
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      await tx.cart.update({
        where: { id: cart.id },
        data: { restaurantId: null, version: { increment: 1 } },
      });
      await invalidateConfirmations(tx, user.id);
      return created;
    });
    return reply.code(201).send(orderResponse(order));
  });

  app.get("/api/orders", async (request) => {
    const user = await requireUser(request, prisma);
    const orders = await prisma.order.findMany({
      where: { userId: user.id },
      orderBy: { placedAt: "desc" },
      take: 50,
    });
    const tracked = await Promise.all(orders.map((order) => syncOrderLifecycle(prisma, user.id, order.id)));
    return { orders: tracked };
  });

  app.get<{ Params: { id: string } }>("/api/orders/:id", async (request) => {
    const user = await requireUser(request, prisma);
    return syncOrderLifecycle(prisma, user.id, request.params.id);
  });

  app.post<{ Params: { id: string } }>("/api/orders/:id/cancel", async (request) => {
    const user = await requireUser(request, prisma);
    return runSerializableTransaction(prisma, request, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${request.params.id}::uuid AND "userId" = ${user.id}::uuid FOR UPDATE`;
      const order = await tx.order.findFirst({ where: { id: request.params.id, userId: user.id } });
      if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", "Order was not found.");
      const caughtUp = await advanceOrderLifecycle(tx, order);
      const cancellableStatuses: readonly OrderStatus[] = [
        OrderStatus.PLACED,
        OrderStatus.ACCEPTED,
        OrderStatus.PREPARING,
      ];
      if (!cancellableStatuses.includes(caughtUp.status)) {
        throw new ApiError(409, "CANCELLATION_NOT_ALLOWED", "This order can no longer be cancelled.");
      }
      const cancelled = await tx.order.update({
        where: { id: caughtUp.id },
        data: { status: OrderStatus.CANCELLED },
      });
      await tx.orderEvent.create({ data: { orderId: caughtUp.id, status: OrderStatus.CANCELLED } });
      const withEvents = await tx.order.findUniqueOrThrow({
        where: { id: cancelled.id },
        include: { restaurant: true, events: { orderBy: { createdAt: "asc" } } },
      });
      return orderResponse(withEvents);
    });
  });

  app.get<{ Params: { id: string } }>("/api/orders/:id/stream", async (request, reply) => {
    const user = await requireUser(request, prisma);
    await syncOrderLifecycle(prisma, user.id, request.params.id);
    const response = reply.raw;
    preserveCorsHeadersForHijackedResponse(request, reply);
    reply.hijack();
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    let disconnected = false;
    response.on("close", () => { disconnected = true; });
    while (!disconnected) {
      const order = await syncOrderLifecycle(prisma, user.id, request.params.id);
      response.write(`event: order-update\ndata: ${JSON.stringify(order)}\n\n`);
      if (order.status === OrderStatus.DELIVERED || order.status === OrderStatus.CANCELLED) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 2000));
    }
    response.end();
    return reply;
  });

  app.get("/mcp", async (_request, reply) =>
    reply.header("allow", "POST, DELETE").code(405).send(),
  );

  app.route({
    method: ["POST", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      const user = await requireUser(request, prisma);
      const token = presentedToken(request);
      if (!token) throw new ApiError(401, "UNAUTHORIZED", "A valid bearer token or session cookie is required.");
      const commerceApiBase = new URL(resolveMcpBaseUrl());
      commerceApiBase.pathname = "/";
      commerceApiBase.search = "";
      commerceApiBase.hash = "";
      const { server: mcpServer, transport } = await createMcpRequestServer(
        token,
        async (method: McpHttpMethod, url: string, payload: unknown, bearerToken: string): Promise<McpDispatchResult> => {
          const apiUrl = new URL(url, commerceApiBase);
          let result: Response;
          try {
            result = await fetch(apiUrl, createMcpFetchOptions(method, payload, bearerToken));
          } catch (error) {
            request.log.error(
              {
                method,
                path: apiUrl.pathname,
                errorType: error instanceof Error ? error.name : "UnknownError",
                errorMessage: error instanceof Error ? error.message : "A non-Error value was thrown.",
              },
              "MCP commerce API request failed",
            );
            return {
              statusCode: 502,
              body: { error: { code: "MCP_DISPATCH_FAILED", message: "Commerce service could not be reached." } },
            };
          }
          let body: unknown;
          try {
            body = await result.json();
          } catch (error) {
            request.log.error(
              {
                method,
                path: apiUrl.pathname,
                statusCode: result.status,
                contentType: result.headers.get("content-type"),
                errorType: error instanceof Error ? error.name : "UnknownError",
                errorMessage: error instanceof Error ? error.message : "A non-Error value was thrown.",
              },
              "MCP commerce API returned non-JSON content",
            );
            return {
              statusCode: 502,
              body: { error: { code: "INVALID_API_RESPONSE", message: "Commerce service returned an invalid response." } },
            };
          }
          if (body === null || typeof body !== "object" || Array.isArray(body)) {
            return {
              statusCode: result.status,
              body: { error: { code: "INVALID_API_RESPONSE", message: "Commerce API returned an invalid response." } },
            };
          }
          return { statusCode: result.status, body: body as Record<string, unknown> };
        },
      );
      preserveCorsHeadersForHijackedResponse(request, reply);
      reply.hijack();
      try {
        await transport.handleRequest(request.raw, reply.raw, request.body);
      } finally {
        await mcpServer.close();
      }
      return reply;
    },
  });

  app.post("/api/chat", async (request, reply) => {
    const user = await requireUser(request, prisma);
    const input = chatRequestSchema.parse(request.body);
    if (!process.env.GEMINI_API_KEY?.trim()) {
      throw new ApiError(503, "LLM_NOT_CONFIGURED", "Set GEMINI_API_KEY before using Genie chat.");
    }
    const token = presentedToken(request);
    if (!token) throw new ApiError(401, "UNAUTHORIZED", "A valid bearer token or session cookie is required.");

    const response = reply.raw;
    preserveCorsHeadersForHijackedResponse(request, reply);
    reply.hijack();
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    const emit = (event: string, data: Record<string, unknown>) => {
      if (!response.destroyed && !response.writableEnded) {
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };
    try {
      const result = await runAgentTurn({
        prisma,
        userId: user.id,
        bearerToken: token,
        request: input,
        onEvent: emit,
        onMcpResultError: (details) =>
          request.log.error(details, "MCP tool returned non-JSON content"),
      });
      emit("done", { session_id: result.sessionId });
    } catch (error) {
      if (error instanceof AgentError) {
        if (error.cause instanceof Error) {
          request.log.error(
            {
              llmCode: error.code,
              providerErrorType: error.cause.name,
              providerErrorMessage: error.cause.message,
            },
            "Gemini provider request failed",
          );
        }
        emit("error", {
          error: {
            code: error.code,
            message: error.message,
            details: error.details,
          },
        });
      } else {
        request.log.error(
          {
            errorType: error instanceof Error ? error.name : "UnknownError",
            errorMessage: error instanceof Error ? error.message : "A non-Error value was thrown.",
          },
          "Genie agent request failed",
        );
        emit("error", {
          error: {
            code: "AGENT_ERROR",
            message: `Genie could not complete this request. Reference: ${request.id}.`,
            details: {},
          },
        });
      }
    } finally {
      response.end();
    }
    return reply;
  });

  app.get("/api/restaurants", async (request) => {
    const user = await requireUser(request, prisma);
    const query = searchQuerySchema.parse(request.query);
    const [dbRestaurants, dbDishes] = await Promise.all([
      prisma.restaurant.findMany(),
      prisma.dish.findMany(),
    ]);
    const restaurants = dbRestaurants.map(toCoreRestaurant);
    const dishes = dbDishes.map(toCoreDish);
    const preferences = profilePreferences(user.profile);
    assertDietPreferenceCompatible(preferences.diet, query.diet);
    const filters: SearchFilters = {
      ...(query.city !== undefined ? { city: query.city } : {}),
      ...(query.cuisine !== undefined ? { cuisine: query.cuisine } : {}),
      ...(query.query !== undefined ? { query: query.query } : {}),
      ...(query.diet !== undefined ? { diet: query.diet } : {}),
      ...(query.veg_only !== undefined ? { vegOnly: query.veg_only } : {}),
      ...(query.max_price !== undefined ? { maxPrice: query.max_price } : {}),
      ...(query.min_rating !== undefined ? { minRating: query.min_rating } : {}),
      ...(query.max_eta_min !== undefined ? { maxEtaMin: query.max_eta_min } : {}),
      ...(query.include_closed !== undefined ? { includeClosed: query.include_closed } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      preferences,
    };
    return {
      restaurants: searchRestaurants(restaurants, dishes, filters).map(({ restaurant, etaMinutes }) => ({
        ...restaurantResponse(restaurant),
        eta_estimate_minutes: etaMinutes,
        eta_is_estimate: true,
      })),
    };
  });

  app.get<{ Params: { id: string } }>("/api/restaurants/:id", async (request) => {
    await requireUser(request, prisma);
    const restaurant = await prisma.restaurant.findUnique({ where: { id: request.params.id } });
    if (!restaurant) throw new ApiError(404, "RESTAURANT_NOT_FOUND", "Restaurant was not found.");
    return { restaurant: restaurantResponse(toCoreRestaurant(restaurant)) };
  });

  app.get<{ Params: { id: string } }>("/api/restaurants/:id/menu", async (request) => {
    const user = await requireUser(request, prisma);
    const query = menuQuerySchema.parse(request.query);
    const restaurant = await prisma.restaurant.findUnique({ where: { id: request.params.id } });
    if (!restaurant) throw new ApiError(404, "RESTAURANT_NOT_FOUND", "Restaurant was not found.");
    const dishes = (await prisma.dish.findMany({ where: { restaurantId: request.params.id } }))
      .map(toCoreDish);
    const requestedAllergens = query.exclude_allergens
      ? query.exclude_allergens.split(",").map((allergen) => allergen.trim()).filter(Boolean)
      : [];
    const profile = profilePreferences(user.profile);
    assertDietPreferenceCompatible(profile.diet, query.diet);
    const excludeAllergens = [...new Set([...(profile.allergens ?? []), ...requestedAllergens])];
    const menu = filterMenu(dishes, {
      ...(query.diet ? { diet: query.diet } : {}),
      ...(profile.diet ? { profileDiet: profile.diet } : {}),
      excludeAllergens,
      ...(query.max_price !== undefined ? { maxPrice: query.max_price } : {}),
      ...(query.max_spice !== undefined ? { maxSpice: query.max_spice } : {}),
      ...(query.query !== undefined ? { query: query.query } : {}),
      ...(query.include_unavailable !== undefined ? { includeUnavailable: query.include_unavailable } : {}),
    });
    const unverifiedAllergenMatches = query.query && excludeAllergens.length > 0
      ? dishes.filter((dish) =>
        dish.available !== false &&
        dish.name.toLocaleLowerCase().includes(query.query!.toLocaleLowerCase()) &&
        !hasCompleteAllergenMetadata(dish.allergens) &&
        isDishEligible(dish, query.diet) &&
        isDishEligible(dish, profile.diet) &&
        (query.max_price === undefined || dish.price <= query.max_price) &&
        (query.max_spice === undefined || dish.spice_level <= query.max_spice),
      ).map(({ id, name }) => ({
        id,
        name: sanitizeCatalogText(name, 120),
        status: "excluded_allergen_information_unavailable",
      }))
      : [];
    return {
      restaurant: restaurantResponse(toCoreRestaurant(restaurant)),
      dishes: menu.dishes.map((dish) => ({
        ...dishResponse(dish),
        allergen_information_status: hasCompleteAllergenMetadata(dish.allergens)
          ? "provided"
          : "unknown",
      })),
      filtered: menu.filtered,
      ...(unverifiedAllergenMatches.length
        ? { unverified_allergen_matches: unverifiedAllergenMatches }
        : {}),
      eta_is_estimate: true,
    };
  });

  return app;
}

export function createMcpFetchOptions(
  method: McpHttpMethod,
  payload: unknown,
  bearerToken: string,
) {
  return {
    method,
    headers: {
      authorization: `Bearer ${bearerToken}`,
      ...(payload !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  };
}

async function requireUser(
  request: FastifyRequest,
  prisma: PrismaClient,
): Promise<AuthenticatedUser> {
  const rawToken = presentedToken(request);
  if (!rawToken) throw new ApiError(401, "UNAUTHORIZED", "A valid bearer token or session cookie is required.");
  const tokenHash = hashToken(rawToken);
  const record = await prisma.apiToken.findUnique({
    where: { tokenHash },
    select: { id: true, userId: true, expiresAt: true, revokedAt: true, user: { select: { profile: true } } },
  });
  if (!record || record.revokedAt || record.expiresAt <= new Date()) {
    throw new ApiError(401, "UNAUTHORIZED", "The token is invalid, revoked, or expired.");
  }
  return { id: record.userId, tokenId: record.id, profile: record.user.profile };
}

function presentedToken(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7).trim() || undefined;
  return request.cookies[SESSION_COOKIE];
}

async function issueToken(
  prisma: Prisma.TransactionClient | PrismaClient,
  userId: string,
  isEvaluation: boolean,
  ttlSeconds: number,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await prisma.apiToken.create({
    data: { userId, tokenHash: hashToken(token), expiresAt, isEvaluation },
  });
  return { token, expiresAt };
}

async function invalidateConfirmations(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  await tx.confirmation.updateMany({
    where: { userId, usedAt: null, invalidatedAt: null },
    data: { invalidatedAt: new Date() },
  });
}

async function lockCart(tx: Prisma.TransactionClient, userId: string): Promise<CartRecord> {
  const cart = await tx.cart.upsert({
    where: { userId },
    create: { userId },
    update: {},
    select: { id: true },
  });
  await tx.$queryRaw`SELECT "id" FROM "Cart" WHERE "id" = ${cart.id}::uuid FOR UPDATE`;
  return tx.cart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
}

function validateOrderLines(
  lines: readonly CartLine[],
  preferences: UserPreferences,
  restaurantId: string,
): void {
  if (lines.length === 0 || lines.length > 30) {
    throw new ApiError(409, "INVALID_CART", "The cart must contain between 1 and 30 distinct dishes.");
  }
  for (const { dish, quantity } of lines) {
    if (dish.restaurant_id !== restaurantId) {
      throw new ApiError(409, "CART_RESTAURANT_MISMATCH", "Cart contains a dish from another restaurant.");
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      throw new ApiError(409, "INVALID_CART", `Dish ${dish.id} has an invalid quantity.`);
    }
    if (
      dish.available === false ||
      !isDishEligible(dish, preferences.diet, preferences.allergens ?? [])
    ) {
      throw new ApiError(409, "DISH_RESTRICTED", `Dish ${dish.id} is unavailable under the current dietary or allergen restrictions.`);
    }
  }
}

function makeCartSnapshot(cart: CartRecord) {
  return {
    cartId: cart.id,
    version: cart.version,
    restaurantId: cart.restaurantId,
    restaurantOpen: cart.restaurant?.isOpen ?? false,
    items: [...cart.items]
      .sort((a, b) => a.dishId.localeCompare(b.dishId))
      .map(({ dish, quantity, notes }) => ({
        dishId: dish.id,
        restaurantId: dish.restaurantId,
        name: dish.name,
        quantity,
        notes,
        unitPrice: dish.price,
        vegType: dish.vegType,
        jainFriendly: dish.jainFriendly,
        spiceLevel: dish.spiceLevel,
        allergens: dish.allergens,
        prepMinutes: dish.prepMinutes,
        available: dish.available,
      })),
  };
}

function makeProfileSnapshot(
  profile: DbProfile,
  deliveryAddress: string,
  paymentMethod: ProfileSnapshot["paymentMethod"],
  explicitBudget: number | null,
): ProfileSnapshot {
  return {
    userId: profile.userId,
    profileId: profile.id,
    diet: profile.diet,
    allergens: profile.allergens,
    city: profile.city,
    latitude: profile.latitude,
    longitude: profile.longitude,
    budget: profile.budget,
    profileUpdatedAt: profile.updatedAt.toISOString(),
    deliveryAddress,
    paymentMethod,
    explicitBudget,
  };
}

function readProfileSnapshot(value: Prisma.JsonValue): ProfileSnapshot {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(500, "INVALID_CONFIRMATION", "Saved confirmation profile data is invalid.");
  }
  const record = value as Prisma.JsonObject;
  const deliveryAddress = record.deliveryAddress;
  const paymentMethod = record.paymentMethod;
  const explicitBudget = record.explicitBudget;
  if (
    typeof record.userId !== "string" ||
    typeof record.profileId !== "string" ||
    typeof record.profileUpdatedAt !== "string" ||
    typeof deliveryAddress !== "string" ||
    (paymentMethod !== "cash" && paymentMethod !== "upi" && paymentMethod !== "card") ||
    (explicitBudget !== null && typeof explicitBudget !== "number")
  ) {
    throw new ApiError(500, "INVALID_CONFIRMATION", "Saved confirmation profile data is invalid.");
  }
  const nullableString = (candidate: Prisma.JsonValue | undefined): string | null =>
    typeof candidate === "string" ? candidate : candidate === null ? null : invalidSnapshotValue();
  const nullableNumber = (candidate: Prisma.JsonValue | undefined): number | null =>
    typeof candidate === "number" ? candidate : candidate === null ? null : invalidSnapshotValue();
  const allergens = record.allergens;
  if (allergens === undefined) return invalidSnapshotValue();
  return {
    userId: record.userId,
    profileId: record.profileId,
    diet: nullableString(record.diet),
    allergens,
    city: nullableString(record.city),
    latitude: nullableNumber(record.latitude),
    longitude: nullableNumber(record.longitude),
    budget: nullableNumber(record.budget),
    profileUpdatedAt: record.profileUpdatedAt,
    deliveryAddress,
    paymentMethod,
    explicitBudget,
  };
}

function invalidSnapshotValue(): never {
  throw new ApiError(500, "INVALID_CONFIRMATION", "Saved confirmation profile data is invalid.");
}

function toJsonInputObject(value: unknown): Prisma.InputJsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a JSON object.");
  }
  const result: { [key: string]: Prisma.InputJsonValue | null } = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    if (nestedValue !== undefined) result[key] = toJsonInputValue(nestedValue);
  }
  return result;
}

function toJsonInputValue(value: unknown): Prisma.InputJsonValue | null {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) return value.map(toJsonInputValue);
  if (typeof value === "object") return toJsonInputObject(value);
  throw new TypeError("Value cannot be represented as JSON.");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record).sort().map(
      (key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`,
    );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function minDefined(...values: Array<number | null | undefined>): number | null {
  const present = values.filter((value): value is number => value !== null && value !== undefined);
  return present.length ? Math.min(...present) : null;
}

function getAllowedWebOrigins(): string[] {
  return [
    ...(process.env.WEB_ORIGIN ? [process.env.WEB_ORIGIN] : []),
    ...(process.env.NODE_ENV === "production"
      ? []
      : ["http://localhost:5173", "http://127.0.0.1:5173"]),
  ];
}

function preserveCorsHeadersForHijackedResponse(
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const origin = request.headers.origin;
  if (!origin || !getAllowedWebOrigins().includes(origin)) return;
  reply.raw.setHeader("Access-Control-Allow-Origin", origin);
  reply.raw.setHeader("Access-Control-Allow-Credentials", "true");
  reply.raw.setHeader("Vary", "Origin");
}

export function findBudgetOverages(
  total: number,
  explicitBudget: number | null | undefined,
  profileBudget: number | null,
): Array<{ source: string; limit: number; over_by: number }> {
  const overages: Array<{ source: string; limit: number; over_by: number }> = [];
  if (total > 2000) overages.push({ source: "order_threshold", limit: 2000, over_by: total - 2000 });
  if (explicitBudget !== null && explicitBudget !== undefined && total > explicitBudget) {
    overages.push({ source: "request_budget", limit: explicitBudget, over_by: total - explicitBudget });
  }
  if (profileBudget !== null && total > profileBudget) {
    overages.push({ source: "profile_budget", limit: profileBudget, over_by: total - profileBudget });
  }
  return overages;
}

export function isEvaluationEnvironmentSafe(
  env: {
    NODE_ENV?: string;
    DATABASE_URL?: string;
    DIRECT_URL?: string;
    ALLOW_EVAL_TOKEN?: string;
  } = process.env,
): boolean {
  if (env.ALLOW_EVAL_TOKEN === "true") return true;
  if (env.NODE_ENV === "production" || !isLoopbackDatabaseUrl(env.DATABASE_URL)) return false;
  return env.DIRECT_URL === undefined || isLoopbackDatabaseUrl(env.DIRECT_URL);
}

function isLoopbackDatabaseUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  } catch {
    return false;
  }
}

async function syncOrderLifecycle(
  prisma: PrismaClient,
  userId: string,
  orderId: string,
): Promise<ReturnType<typeof orderResponse>> {
  const order = await runSerializableTransaction(prisma, undefined, async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
    const current = await tx.order.findFirst({ where: { id: orderId, userId } });
    if (!current) throw new ApiError(404, "ORDER_NOT_FOUND", "Order was not found.");
    await advanceOrderLifecycle(tx, current);
    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { restaurant: true, events: { orderBy: { createdAt: "asc" } } },
    });
  });
  return orderResponse(order);
}

async function advanceOrderLifecycle(
  tx: Prisma.TransactionClient,
  order: DbOrder,
): Promise<DbOrder> {
  if (order.status === OrderStatus.CANCELLED || order.status === OrderStatus.DELIVERED) return order;
  const currentIndex = ORDER_STEPS.findIndex(({ status }) => status === order.status);
  if (currentIndex < 0) throw new ApiError(500, "INVALID_ORDER_STATUS", "Order has an invalid lifecycle status.");
  const elapsedSeconds = Math.max(0, (Date.now() - order.placedAt.getTime()) / 1000);
  let targetIndex = currentIndex;
  for (let index = currentIndex + 1; index < ORDER_STEPS.length; index += 1) {
    const step = ORDER_STEPS[index];
    if (step && elapsedSeconds >= step.afterSeconds) targetIndex = index;
  }
  if (targetIndex === currentIndex) return order;
  const transitions = ORDER_STEPS.slice(currentIndex + 1, targetIndex + 1);
  await tx.orderEvent.createMany({
    data: transitions.map(({ status, afterSeconds }) => ({
      orderId: order.id,
      status,
      createdAt: new Date(order.placedAt.getTime() + afterSeconds * 1000),
    })),
  });
  const target = ORDER_STEPS[targetIndex];
  if (!target) throw new ApiError(500, "INVALID_ORDER_STATUS", "Order lifecycle configuration is invalid.");
  return tx.order.update({ where: { id: order.id }, data: { status: target.status } });
}

function orderResponse(order: OrderRecord) {
  return {
    id: order.id,
    status: order.status,
    restaurant: restaurantResponse(toCoreRestaurant(order.restaurant)),
    total: order.total,
    address: order.address,
    payment_method: order.paymentMethod,
    placed_at: order.placedAt.toISOString(),
    snapshot: order.snapshot,
    events: order.events.map((event) => ({
      status: event.status,
      occurred_at: event.createdAt.toISOString(),
    })),
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function setSessionCookie(
  reply: FastifyReply,
  token: string,
  expiresAt: Date,
  secure: boolean,
): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    secure,
    sameSite: "lax",
    expires: expiresAt,
  });
}

function profilePreferences(profile: DbProfile | null): UserPreferences {
  if (!profile) return {};
  const allergens = Array.isArray(profile.allergens)
    ? profile.allergens.filter((value): value is string => typeof value === "string")
    : [];
  const diet = isDiet(profile.diet) ? profile.diet : undefined;
  const coordinates: Coordinates | undefined =
    profile.latitude !== null && profile.longitude !== null
      ? { lat: profile.latitude, lng: profile.longitude }
      : undefined;
  return {
    ...(diet ? { diet } : {}),
    allergens,
    ...(profile.city ? { city: profile.city } : {}),
    ...(coordinates ? { coordinates } : {}),
  };
}

function assertDietPreferenceCompatible(
  profileDiet: Diet | undefined,
  requestedDiet: Diet | undefined,
): void {
  if (requestedDiet === "nonveg" && profileDiet && profileDiet !== "nonveg") {
    throw new ApiError(
      409,
      "PROFILE_DIET_CONFLICT",
      "Your saved dietary preference does not allow non-vegetarian dishes. Update Food preferences before searching for them.",
    );
  }
}

function toCoreRestaurant(restaurant: DbRestaurant): Restaurant {
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    description: restaurant.description,
    lat: restaurant.latitude,
    lng: restaurant.longitude,
    rating: restaurant.rating,
    open_hours: restaurant.openHours,
    is_open: restaurant.isOpen,
    price_band: restaurant.priceBand,
  };
}

function toCoreDish(dish: DbDish): Dish {
  if (!isVegType(dish.vegType)) {
    throw new ApiError(500, "INVALID_CATALOG_DATA", `Dish ${dish.id} has an invalid dietary classification.`);
  }
  return {
    id: dish.id,
    restaurant_id: dish.restaurantId,
    name: dish.name,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    allergens: dish.allergens,
    price: dish.price,
    prep_minutes: dish.prepMinutes,
    rating: dish.rating,
    ...(dish.description !== null ? { description: dish.description } : {}),
    available: dish.available,
  };
}

function restaurantResponse(restaurant: Restaurant): Restaurant {
  return {
    ...restaurant,
    name: sanitizeCatalogText(restaurant.name, 120),
    description: sanitizeCatalogText(restaurant.description),
  };
}

function dishResponse(dish: Dish): Dish {
  return {
    ...dish,
    name: sanitizeCatalogText(dish.name, 120),
    ...(dish.description ? { description: sanitizeCatalogText(dish.description) } : {}),
  };
}

function serializeCart(cart: CartRecord | null, preferences: UserPreferences) {
  if (!cart) {
    return { id: null, restaurant: null, items: [], pricing: null, eta_estimate_minutes: null };
  }
  const lines: CartLine[] = cart.items.map((item) => ({
    dish: toCoreDish(item.dish),
    quantity: item.quantity,
  }));
  const pricing = lines.length ? calculatePrice(lines) : null;
  const restaurant = cart.restaurant ? toCoreRestaurant(cart.restaurant) : null;
  return {
    id: cart.id,
    version: cart.version,
    restaurant: restaurant ? restaurantResponse(restaurant) : null,
    items: cart.items.map((item) => ({
      dish: dishResponse(toCoreDish(item.dish)),
      quantity: item.quantity,
      notes: item.notes,
      line_subtotal: item.dish.price * item.quantity,
    })),
    pricing,
    eta_estimate_minutes:
      restaurant && lines.length
        ? cartEtaMinutes(lines, restaurant, preferences.coordinates)
        : null,
    eta_is_estimate: true,
  };
}

function isDishEligibleForProfile(dish: Dish, preferences: UserPreferences): boolean {
  return filterMenu([dish], {
    ...(preferences.diet ? { diet: preferences.diet } : {}),
    excludeAllergens: preferences.allergens ?? [],
  }).dishes.length === 1;
}

function isDiet(value: string | null): value is Diet {
  return value === "veg" || value === "jain" || value === "eggetarian" || value === "nonveg";
}

function isVegType(value: string): value is Dish["veg_type"] {
  return value === "veg" || value === "egg" || value === "nonveg";
}

function parseTtl(value: string | undefined): number {
  const ttl = value === undefined ? 86400 : Number(value);
  if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > 60 * 60 * 24 * 30) {
    throw new Error("TOKEN_TTL_SECONDS must be an integer from 60 to 2592000.");
  }
  return ttl;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}
