import Fastify from "fastify";
import { apiFastifyOptions, createApiApp } from "./api-app.js";

const app = createApiApp({ fastify: Fastify(apiFastifyOptions) });
const port = Number(process.env.PORT ?? 3000);
await app.listen({ host: "0.0.0.0", port });
