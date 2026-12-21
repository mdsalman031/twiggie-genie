import { createApiApp } from "./api-app.js";

const app = createApiApp();
const port = Number(process.env.PORT ?? 3000);
await app.listen({ host: "0.0.0.0", port });
