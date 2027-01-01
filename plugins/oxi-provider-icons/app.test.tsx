import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ComponentType } from "react";

/**
 * A small collector stand-in for the SDK. Like the host, it copies the
 * registered icons only after every content script has mounted.
 */
interface Registration {
  providerKind: string;
  providerId: string;
  icon: ComponentType<{ className?: string }>;
}
interface Script {
  id: string;
  mount(context: { pluginId: string; generation: number; signal: AbortSignal }): unknown;
}
const state = vi.hoisted(() => ({ setup: null as null | ((app: unknown) => void) }));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  definePluginApp: (setup: (app: unknown) => void) => {
    state.setup = setup;
    return setup;
  },
  useSettings: () => ({ values: {}, isLoading: false }),
}));

import "./app.js";
import { createIcon, defaultIcons } from "./icons.js";

const DEFAULT_IDS = [
  "acp-agy",
  "acp-oxi-google-ultra",
  "acp-opencode-kimi",
  "acp-oxi-cursor",
  "acp-oxi-devin-pool",
  "acp-opencode-go",
  "acp-opencode-zai",
  "acp-opencode-neuraldeep",
];

/** Ids with a mark of the host; the plugin leaves them alone by default. */
const HOST_IDS = ["codex", "claude-code", "acp-cursor", "acp-antigravity", "acp-grok"];

async function publishedIcons(signal = new AbortController().signal) {
  const icons: Registration[] = [];
  const scripts: Script[] = [];
  const sections: { id: string }[] = [];
  state.setup!({
    slots: {
      experimental_providerIcon(registration: Registration) {
        if (icons.some((icon) => icon.providerId === registration.providerId)) {
          throw new Error(`duplicate ${registration.providerId}`);
        }
        icons.push(registration);
      },
      settingsSection: (section: { id: string }) => sections.push(section),
    },
    contentScripts: { register: (script: Script) => scripts.push(script) },
  });
  for (const script of scripts) {
    await script.mount({ pluginId: "oxi-provider-icons", generation: 1, signal });
  }
  return { icons: new Map(icons.map((icon) => [icon.providerId, icon])), sections };
}

function draw(Icon: ComponentType<{ className?: string }>) {
  return renderToStaticMarkup(<Icon className="size-full" />);
}

const fetchMock = vi.fn<typeof fetch>();
function saved(extraIcons: unknown) {
  fetchMock.mockResolvedValue(Response.json({ extraIcons }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe("icons without a setting", () => {
  it("registers exactly the known agent providers", async () => {
    saved("");
    const { icons, sections } = await publishedIcons();
    expect([...icons.keys()].sort()).toEqual([...DEFAULT_IDS].sort());
    for (const icon of icons.values()) expect(icon.providerKind).toBe("agent");
    for (const id of HOST_IDS) expect(icons.has(id), id).toBe(false);
    expect(sections).toHaveLength(1);
  });

  it("draws the registered mark of every provider", async () => {
    saved("");
    const { icons } = await publishedIcons();
    for (const [id, spec] of Object.entries(defaultIcons)) {
      expect(draw(icons.get(id)!.icon), id).toBe(draw(createIcon(spec)));
    }
  });
});

describe("icons from the setting", () => {
  it("adds ids the code does not know, also those of the host", async () => {
    saved("acp-example-one EX\nacp-example-two @gemini pool\ncodex @codex pool");
    const { icons } = await publishedIcons();
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/v1/plugins/oxi-provider-icons/http/extra-icons");
    expect(icons.size).toBe(DEFAULT_IDS.length + 3);
    expect(draw(icons.get("acp-example-one")!.icon)).toBe(
      draw(createIcon({ mark: { letters: "EX" }, pool: false })),
    );
    expect(draw(icons.get("codex")!.icon)).toBe(
      draw(createIcon({ mark: { name: "codex" }, pool: true })),
    );
  });

  it("replaces the mark of a known provider", async () => {
    saved("acp-agy AG");
    const { icons } = await publishedIcons();
    expect(icons.size).toBe(DEFAULT_IDS.length);
    expect(draw(icons.get("acp-agy")!.icon)).toBe(
      draw(createIcon({ mark: { letters: "AG" }, pool: false })),
    );
  });

  it("skips a wrong line and keeps the others", async () => {
    saved("acp-example-one TOOLONG\nacp-example-two EB");
    const { icons } = await publishedIcons();
    expect(icons.has("acp-example-one")).toBe(false);
    expect(icons.has("acp-example-two")).toBe(true);
    expect(icons.size).toBe(DEFAULT_IDS.length + 1);
  });
});

describe("the setting cannot be read", () => {
  it.each([
    ["a refused request", () => fetchMock.mockResolvedValue(new Response("no", { status: 503 }))],
    ["no connection", () => fetchMock.mockRejectedValue(new TypeError("offline"))],
    ["an answer that is not JSON", () => fetchMock.mockResolvedValue(new Response("<html>"))],
    ["an answer without the text", () => saved(7)],
  ])("keeps the built-in icons after %s", async (_name, prepare) => {
    prepare();
    const { icons } = await publishedIcons();
    expect([...icons.keys()].sort()).toEqual([...DEFAULT_IDS].sort());
    expect(console.warn).toHaveBeenCalledOnce();
  });

  it("stops waiting before BB gives up on the script", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new DOMException("stop", "AbortError")));
    }));
    const published = publishedIcons();
    await vi.advanceTimersByTimeAsync(9_000);
    expect((await published).icons.size).toBe(DEFAULT_IDS.length);
  });

  it("is silent when BB replaces the plugin meanwhile", async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      init!.signal!.throwIfAborted();
      return Response.json({ extraIcons: "" });
    });
    const { icons } = await publishedIcons(AbortSignal.abort());
    expect(icons.size).toBe(DEFAULT_IDS.length);
    expect(console.warn).not.toHaveBeenCalled();
  });
});
