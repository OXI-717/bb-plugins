// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { registerPoolCli } from "./src/cli.js";
import { managementCli } from "./src/management-boundary.js";

// BB shows these texts on the English card of the plugin. The pages of the plugin itself are Russian.
const CYRILLIC = /\p{Script=Cyrillic}/u;
type Text = [place: string, text: string];

/** Every string in a registration; React components are functions and hold no text of the card. */
const texts = (value: unknown, place: string): Text[] => typeof value === "string" ? [[place, value]]
  : value && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => texts(item, `${place}.${key}`)) : [];

function cliTexts(): Text[] {
  let registered: unknown;
  const bb = { cli: { register: (definition: unknown) => { registered = definition; } } } as never;
  const unused = {} as never;
  registerPoolCli(managementCli(bb, unused), unused, unused, unused, unused);
  return texts(registered, "cli");
}

const skillTexts = (): Text[] => readdirSync("skills").map(name => {
  const description = /^description:\s*(.+)$/m.exec(readFileSync(`skills/${name}/SKILL.md`, "utf8"))?.[1];
  return [`skills.${name}`, description ?? ""];
});

it("gives BB only English texts for the card of the plugin", async () => {
  const slots = texts(await loadPluginApp(() => import("./app")), "app"), cli = cliTexts(), skills = skillTexts();
  // Each source is really read, otherwise the check below would pass on nothing.
  expect(slots.map(([, text]) => text)).toContain("Thread account");
  expect(cli.filter(([place]) => place.endsWith(".summary")).length).toBeGreaterThan(20);
  expect(skills.length).toBeGreaterThan(0);
  expect(skills.every(([, text]) => text.length > 0)).toBe(true);
  expect([...slots, ...cli, ...skills].filter(([, text]) => CYRILLIC.test(text))).toEqual([]);
});
