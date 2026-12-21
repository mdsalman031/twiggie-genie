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
        async (_method, _url, _payload, bearerToken) => ({
          statusCode: bearerToken === "test-token" ? 200 : 401,
          body: { cart: { id: "cart-1" } },
        }),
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
    assert.ok(tools.tools.some(({ name }) => name === "view_cart"));

    const result = await client.callTool({ name: "view_cart", arguments: {} });
    assert.deepEqual(result.structuredContent, { cart: { id: "cart-1" } });
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => error ? reject(error) : resolve());
    });
  }
});
