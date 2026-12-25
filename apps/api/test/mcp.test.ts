import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpRequestServer } from "../src/mcp.js";

test("stateless MCP requests work when every HTTP request uses a fresh server", async () => {
  const httpServer = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(405, { Allow: "POST, DELETE" });
      response.end();
      return;
    }

    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const requestBody = Buffer.concat(chunks).toString("utf8");
      const body = requestBody ? JSON.parse(requestBody) as unknown : undefined;
      const { server, transport } = await createMcpRequestServer(
        "test-token",
        async (_method, url, _payload, bearerToken) => {
          if (bearerToken !== "test-token") {
            return { statusCode: 401, body: { error: { code: "UNAUTHORIZED", message: "Bad token" } } };
          }
          if (url === "/api/orders/place") {
            return {
              statusCode: 409,
              body: { error: { code: "CONFIRMATION_EXPIRED", message: "Confirmation expired." } },
            };
          }
          return {
            statusCode: 200,
            body: {
              cart: {
                id: "cart-1",
                version: 0,
                restaurant: null,
                items: [],
                pricing: null,
                eta_estimate_minutes: null,
                eta_is_estimate: true,
              },
            },
          };
        },
      );
      try {
        await transport.handleRequest(request, response, body);
      } finally {
        await server.close();
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "stateless-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${address.port}/mcp`),
    { requestInit: { headers: { authorization: "Bearer test-token" } } },
  );

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const expectedTools = [
      "search_restaurants",
      "get_menu",
      "add_to_cart",
      "view_cart",
      "preview_order",
      "place_order",
      "track_order",
      "cancel_order",
    ];
    for (const name of expectedTools) {
      const tool = tools.tools.find((entry) => entry.name === name);
      assert.ok(tool, `Expected MCP tool ${name} to be registered.`);
      assert.ok(tool.inputSchema, `Expected ${name} to expose inputSchema.`);
      assert.ok(tool.outputSchema, `Expected ${name} to expose outputSchema.`);
    }

    const result = await client.callTool({ name: "view_cart", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      cart: {
        id: "cart-1",
        version: 0,
        restaurant: null,
        items: [],
        pricing: null,
        eta_estimate_minutes: null,
        eta_is_estimate: true,
      },
    });

    const failedOrder = await client.callTool({
      name: "place_order",
      arguments: { confirmation_id: "00000000-0000-4000-8000-000000000000" },
    });
    assert.equal(failedOrder.isError, true);
    assert.equal(failedOrder.structuredContent, undefined);
    const errorContent = failedOrder.content as Array<{ type: string; text: string }>;
    assert.deepEqual(JSON.parse(errorContent[0]!.text), {
      error: { code: "CONFIRMATION_EXPIRED", message: "Confirmation expired." },
    });
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => error ? reject(error) : resolve());
    });
  }
});
