import Fastify from "fastify";
import { apiFastifyOptions, createApiApp } from "./api-app.js";

const fastify = Fastify(apiFastifyOptions);
createApiApp({ fastify });
const port = Number(process.env.PORT ?? 3000);
fastify.listen({ port });
