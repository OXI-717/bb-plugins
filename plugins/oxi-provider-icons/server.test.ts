import { expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin from "./server.js";

it("declares one checked text setting and serves its current value to the app", async () => {
  let saved = "";
  const defined: Record<string, Record<string, unknown>>[] = [];
  const routes: { method: string; path: string; handler: () => Promise<Response>; options: unknown }[] = [];
  plugin({
    settings: {
      define(descriptors: Record<string, Record<string, unknown>>) {
        defined.push(descriptors);
        return { get: async () => ({ extraIcons: saved }) };
      },
    },
    http: {
      route: (method: string, path: string, handler: () => Promise<Response>, options: unknown) =>
        routes.push({ method, path, handler, options }),
    },
  } as unknown as BbPluginApi);

  expect(Object.keys(defined[0]!)).toEqual(["extraIcons"]);
  const setting = defined[0]!.extraIcons!;
  expect(setting).toMatchObject({ type: "string", default: "", experimental_multiline: true });
  expect(setting.label).toBe("Дополнительные значки / Extra icons");

  // No options: BB admits only signed-in callers from its own origin.
  expect(routes.map(({ method, path, options }) => ({ method, path, options }))).toEqual([
    { method: "GET", path: "/extra-icons", options: undefined },
  ]);
  saved = "acp-example EX";
  const response = await routes[0]!.handler();
  expect(await response.json()).toEqual({ extraIcons: "acp-example EX" });
  expect(response.headers.get("cache-control")).toBe("no-store");
});
