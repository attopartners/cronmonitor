import { Hono } from "hono";
import { api } from "./api/routes";
import type { Env } from "./env";
import { runScheduled } from "./tick";
import { web } from "./web";

export const app = new Hono<{ Bindings: Env }>();

app.get("/healthz", (c) => c.text("ok"));
app.route("/api/v1", api);
app.route("/", web);

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    await runScheduled(env, ctx);
  },
} satisfies ExportedHandler<Env>;
