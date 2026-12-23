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
      : { content, structuredContent: result.body, isError: true };
  };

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
    },
    async (args) => tool("POST", "/api/cart/items", args),
  );

  server.registerTool(
    "view_cart",
    {
      title: "View cart",
      description: "Show the authenticated user's current cart, pricing, and estimated ETA.",
      inputSchema: z.object({}).strict(),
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
    },
    async (args) => tool("POST", "/api/orders/place", args),
  );

  server.registerTool(
    "track_order",
    {
      title: "Track order",
      description: "Get the current authenticated user's order status and lifecycle events.",
      inputSchema: z.object({ order_id: z.string().uuid() }).strict(),
    },
    async ({ order_id }) => tool("GET", `/api/orders/${order_id}`),
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel order",
      description: "Cancel an owned order only while its status is PLACED, ACCEPTED, or PREPARING.",
      inputSchema: z.object({ order_id: z.string().uuid() }).strict(),
    },
    async ({ order_id }) => tool("POST", `/api/orders/${order_id}/cancel`, {}),
  );

  await server.connect(transport);
  return { server, transport };
}
