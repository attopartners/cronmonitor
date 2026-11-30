import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

it("smoke: worker boots and /healthz returns 200", async () => {
  const res = await SELF.fetch("https://cron.atto.dev/healthz");
  expect(res.status).toBe(200);
});
