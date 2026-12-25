import { expect, test } from "vitest";
import { webhookWorld, USER } from "../../adapters/memory/webhook-fixture";
import { createWebhookBodySchema } from "../../shared/webhooks";
import { NodeWebhookTransport } from "./webhook-transport";
import { WebhookService } from "../../core/webhook/service";
import type { AddressResolver } from "../../core/webhook/transport";

test("creating a webhook does not tell whether a name exists in the server's private DNS", async () => {
  const w = await webhookWorld();
  await w.addProject("p1");
  const privateZone: Record<string, string[]> = { "db.corp.example.com": ["10.0.0.5"] };
  const resolver: AddressResolver = { resolve: async (name) => privateZone[name] ?? [] };
  const service = new WebhookService({ ...w.deps, transport: new NodeWebhookTransport(resolver, new Set()) });
  const ask = (name: string) => service.create("p1", { url: `https://${name}/`, events: ["*"], description: null }, USER);
  expect(await ask("db.corp.example.com")).toEqual(await ask("nothing.corp.example.com"));
});

test.each([["\u001b[2J", false], ["\u202eevil", false], ["Größe 東京", true]])("description %j", (description, ok) => {
  expect(createWebhookBodySchema.safeParse({ url: "https://a.example.com/", events: ["*"], description }).success).toBe(ok);
});
