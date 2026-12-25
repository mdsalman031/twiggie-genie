import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export type McpHttpMethod = "GET" | "POST" | "DELETE";

export interface McpDispatchResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export type McpDispatcher = (
  method: McpHttpMethod,
  url: string,
  payload: unknown,
  bearerToken: string,
) => Promise<McpDispatchResult>;

export interface McpRequestServer {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

export async function createMcpRequestServer(
  bearerToken: string,
  dispatch: McpDispatcher,
): Promise<McpRequestServer> {
  const server = new McpServer({ name: "twiggy-genie", version: "0.1.0" });
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true,
  });

  const invoke = async (
    method: McpHttpMethod,
    url: string,
    payload?: unknown,
  ) => dispatch(method, url, payload, bearerToken);

  const tool = async (
    method: McpHttpMethod,
    url: string,
    payload?: unknown,
  ) => {
    const result = await invoke(method, url, payload);
    const content = [{ type: "text" as const, text: JSON.stringify(result.body) }];
    return result.statusCode >= 200 && result.statusCode < 300
      ? { content, structuredContent: result.body }
      : { content, isError: true };
  };

  const restaurantOutputSchema = z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    description: z.string(),
    lat: z.number(),
    lng: z.number(),
    rating: z.number(),
    open_hours: z.string(),
    is_open: z.boolean(),
    price_band: z.number(),
  });

  const dishOutputSchema = z.object({
    id: z.string(),
    restaurant_id: z.string(),
    name: z.string(),
    veg_type: z.enum(["veg", "egg", "nonveg"]),
    jain_friendly: z.boolean(),
    spice_level: z.number(),
    allergens: z.unknown().optional(),
    price: z.number(),
    prep_minutes: z.number(),
    rating: z.number(),
    description: z.string().optional(),
    available: z.boolean().optional(),
  });

  const pricingOutputSchema = z.object({
    subtotal: z.number(),
    deliveryFee: z.number(),
    tax: z.number(),
    total: z.number(),
  });

  const cartOutputSchema = z.object({
    cart: z.object({
      id: z.string().nullable(),
      version: z.number().int().optional(),
      restaurant: restaurantOutputSchema.nullable(),
      items: z.array(z.object({
        dish: dishOutputSchema,
        quantity: z.number().int(),
        notes: z.string().nullable(),
        line_subtotal: z.number(),
      })),
      pricing: pricingOutputSchema.nullable(),
      eta_estimate_minutes: z.number().nullable(),
      eta_is_estimate: z.boolean().optional(),
    }),
  });

  const orderStatusSchema = z.enum([
    "PLACED",
    "ACCEPTED",
    "PREPARING",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
    "CANCELLED",
  ]);

  const orderOutputSchema = z.object({
    id: z.string(),
    status: orderStatusSchema,
    restaurant: restaurantOutputSchema,
    total: z.number(),
    address: z.string(),
    payment_method: z.string(),
    placed_at: z.string(),
    snapshot: z.unknown(),
    events: z.array(z.object({
      status: orderStatusSchema,
      occurred_at: z.string(),
    })),
  });

  server.registerTool(
    "search_restaurants",
    {
      title: "Search restaurants",
      description: "Find open restaurants by city, cuisine, diet, price, rating, and estimated ETA. Never guess a city: city must be named by the user in the current or earlier conversation; ask which city if none is known. Use diet for a dietary request; query is only for restaurant, cuisine, or dish names. Saved profile restrictions remain enforced.",
      inputSchema: z.object({
        query: z.string().trim().min(1).max(128).optional(),
        cuisine: z.string().trim().min(1).max(64).optional(),
        diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional(),
        veg_only: z.boolean().optional(),
        max_price: z.number().finite().min(0).optional(),
        min_rating: z.number().finite().min(0).max(5).optional(),
        max_eta_min: z.number().int().min(0).optional(),
        city: z.string().trim().min(1).max(64).optional(),
        include_closed: z.boolean().optional(),
        limit: z.number().int().min(1).max(25).optional(),
      }).strict(),
      outputSchema: z.object({
        restaurants: z.array(restaurantOutputSchema.extend({
          eta_estimate_minutes: z.number(),
          eta_is_estimate: z.boolean(),
        })),
      }),
    },
    async (args) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) params.set(key, String(value));
      }
      return tool("GET", `/api/restaurants?${params.toString()}`);
    },
  );

  server.registerTool(
    "get_menu",
    {
      title: "Get restaurant menu",
      description: "Get a restaurant menu, applying the user's profile restrictions by default. Its query matches dish names; use diet and exclude_allergens for request-specific constraints. If unverified_allergen_matches is present, those dishes are listed but excluded because allergen information is missing or incomplete; never claim they are safe or try to add them.",
      inputSchema: z.object({
        restaurant_id: z.string().regex(/^R\d{3}$/),
        diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]).optional(),
        exclude_allergens: z.array(z.string().trim().min(1).max(64)).optional(),
        max_price: z.number().finite().min(0).optional(),
        max_spice: z.number().int().min(0).max(5).optional(),
        query: z.string().trim().min(1).max(128).optional(),
        include_unavailable: z.boolean().optional(),
      }).strict(),
      outputSchema: z.object({
        restaurant: restaurantOutputSchema,
        dishes: z.array(dishOutputSchema.extend({
          allergen_information_status: z.enum(["provided", "unknown"]),
        })),
        filtered: z.object({
          dietaryOrAllergen: z.number().int(),
          priceOrSpice: z.number().int(),
          unavailable: z.number().int(),
        }),
        unverified_allergen_matches: z.array(z.object({
          id: z.string(),
          name: z.string(),
          status: z.string(),
        })).optional(),
        eta_is_estimate: z.boolean(),
      }),
    },
    async ({ restaurant_id, exclude_allergens, ...filters }) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) {
        if (value !== undefined) params.set(key, String(value));
      }
      if (exclude_allergens?.length) {
        params.set("exclude_allergens", exclude_allergens.join(","));
      }
      return tool("GET", `/api/restaurants/${restaurant_id}/menu?${params.toString()}`);
    },
  );

  server.registerTool(
    "add_to_cart",
    {
      title: "Add dish to cart",
      description: "Add or replace a dish quantity in the user's cart; cross-restaurant changes require clear_existing consent.",
      inputSchema: z.object({
        restaurant_id: z.string().regex(/^R\d{3}$/),
        dish_id: z.string().regex(/^D\d{4}$/),
        quantity: z.number().int().min(0).max(20),
        replace: z.boolean().optional(),
        clear_existing: z.boolean().optional(),
        notes: z.string().trim().max(250).optional(),
      }).strict(),
      outputSchema: cartOutputSchema,
    },
    async (args) => tool("POST", "/api/cart/items", args),
  );

  server.registerTool(
    "view_cart",
    {
      title: "View cart",
      description: "Show the authenticated user's current cart, pricing, and estimated ETA.",
      inputSchema: z.object({}).strict(),
      outputSchema: cartOutputSchema,
    },
    async () => tool("GET", "/api/cart"),
  );

  server.registerTool(
    "preview_order",
    {
      title: "Preview order",
      description: "Validate the cart and return its exact total, budget warnings, and a short-lived confirmation.",
      inputSchema: z.object({
        address: z.string().trim().min(1).max(500).optional(),
        payment_method: z.enum(["cash", "upi", "card"]).optional(),
        budget_limit: z.number().finite().min(0).optional(),
      }).strict(),
      outputSchema: z.object({
        confirmation_id: z.string().uuid(),
        expires_at: z.string(),
        restaurant: restaurantOutputSchema,
        items: z.array(z.object({
          dish: dishOutputSchema,
          quantity: z.number().int(),
          line_subtotal: z.number(),
        })),
        pricing: pricingOutputSchema,
        delivery_address: z.string(),
        payment_method: z.string(),
        eta_estimate_minutes: z.number(),
        eta_is_estimate: z.boolean(),
        requires_budget_ack: z.boolean(),
        overages: z.array(z.object({
          source: z.string(),
          limit: z.number(),
          over_by: z.number(),
        })),
      }),
    },
    async (args) => tool("POST", "/api/orders/preview", args),
  );

  server.registerTool(
    "place_order",
    {
      title: "Place confirmed order",
      description: "Place an order only with its valid preview confirmation; over-budget orders require ack_over_budget.",
      inputSchema: z.object({
        confirmation_id: z.string().uuid(),
        ack_over_budget: z.boolean().optional(),
      }).strict(),
      outputSchema: orderOutputSchema,
    },
    async (args) => tool("POST", "/api/orders/place", args),
  );

  server.registerTool(
    "track_order",
    {
      title: "Track order",
      description: "Get the current authenticated user's order status and lifecycle events.",
      inputSchema: z.object({ order_id: z.string().uuid() }).strict(),
      outputSchema: orderOutputSchema,
    },
    async ({ order_id }) => tool("GET", `/api/orders/${order_id}`),
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order",
      description: "Cancel an owned order only while its status is PLACED, ACCEPTED, or PREPARING.",
      inputSchema: z.object({ order_id: z.string().uuid() }).strict(),
      outputSchema: orderOutputSchema,
    },
    async ({ order_id }) => tool("POST", `/api/orders/${order_id}/cancel`, {}),
  );

  await server.connect(transport);
  return { server, transport };
}
