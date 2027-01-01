// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createIcon, defaultIcons } from "./icons.js";
import { iconSvg, markNames, type IconSpec } from "./marks.js";

const POOL_IDS = [
  "acp-agy",
  "acp-opencode-zai",
  "acp-opencode-kimi",
  "acp-opencode-go",
  "acp-opencode-neuraldeep",
  "acp-oxi-cursor",
  "acp-oxi-devin-pool",
];

/** Every ready mark and some letters, each with and without the badge. */
const SPECS: [string, IconSpec][] = [
  ...markNames.map((name) => ({ name })),
  { letters: "V" },
  { letters: "EX" },
  { letters: "Б7" },
].flatMap((mark) =>
  [false, true].map((pool): [string, IconSpec] => [
    `${"name" in mark ? `@${mark.name}` : mark.letters}${pool ? " pool" : ""}`,
    { mark, pool },
  ]),
);

function parseSvg(svg: string) {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  expect(doc.querySelector("parsererror")).toBeNull();
  return doc.documentElement;
}

/** The badge is the last shape of a pooled mark. */
function badge(spec: IconSpec) {
  return parseSvg(iconSvg(spec)).lastElementChild!.outerHTML;
}

describe("pool badge", () => {
  it("marks exactly the seven providers behind the pool", () => {
    const pooled = Object.entries(defaultIcons).filter(([, spec]) => spec.pool).map(([id]) => id);
    expect(pooled.sort()).toEqual([...POOL_IDS].sort());
  });

  it("is the same shape on every mark", () => {
    const shapes = SPECS.filter(([, spec]) => spec.pool).map(([, spec]) => badge(spec));
    expect(new Set(shapes).size).toBe(1);
  });

  it("is absent from a mark without the pool", () => {
    const pooled = badge({ mark: { name: "antigravity" }, pool: true });
    for (const [name, spec] of SPECS) {
      if (!spec.pool) expect(iconSvg(spec).includes("mask"), name).toBe(false);
    }
    expect(badge({ mark: { name: "antigravity" }, pool: false })).not.toBe(pooled);
  });
});

describe("drawings", () => {
  it.each(SPECS)("%s is a static 24x24 svg in opaque black", (_name, spec) => {
    const svg = parseSvg(iconSvg(spec));
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("width")).toBe("24");
    expect(svg.getAttribute("height")).toBe("24");
    const allowed = new Set(["svg", "g", "path", "rect", "circle", "mask", "text"]);
    for (const el of [svg, ...svg.querySelectorAll("*")]) {
      expect(allowed.has(el.tagName), el.tagName).toBe(true);
      for (const name of el.getAttributeNames()) {
        expect(/^on|href|style/i.test(name), name).toBe(false);
      }
      for (const paint of ["fill", "stroke"]) {
        const value = el.getAttribute(paint);
        const inMask = el.closest("mask") !== null;
        expect([null, "none", "#000", ...(inMask ? ["#fff"] : [])]).toContain(value);
      }
    }
  });

  it("differ from each other", () => {
    expect(new Set(SPECS.map(([, spec]) => iconSvg(spec))).size).toBe(SPECS.length);
  });

  it("refuse letters that are not one or two letters or digits", () => {
    for (const letters of ["", "ABC", "<a", "&", "\"", " "]) {
      expect(() => iconSvg({ mark: { letters }, pool: false }), letters).toThrow();
    }
  });
});

describe("rendered marks: native mask span", () => {
  it.each(SPECS)("%s is a host-sized span that lets taps through", (_name, spec) => {
    const Mark = createIcon(spec);
    const doc = new DOMParser().parseFromString(
      renderToStaticMarkup(<Mark className="size-full" />),
      "text/html",
    );
    const root = doc.body.firstElementChild!;
    expect(root.tagName).toBe("SPAN");
    expect(root.getAttribute("class")).toBe("size-full");
    expect(root.getAttribute("aria-hidden")).toBe("true");
    expect(doc.querySelector("svg")).toBeNull();

    const style = root.getAttribute("style")!;
    const url = `url("data:image/svg+xml,${encodeURIComponent(iconSvg(spec))}")`;
    for (const rule of [
      "display:inline-block",
      "background-color:currentColor",
      "pointer-events:none",
      `mask-image:${url}`,
      `-webkit-mask-image:${url}`,
      "mask-repeat:no-repeat",
      "-webkit-mask-repeat:no-repeat",
      "mask-position:center",
      "-webkit-mask-position:center",
      "mask-size:contain",
      "-webkit-mask-size:contain",
    ]) {
      expect(`;${style}`, rule).toContain(`;${rule}`);
    }
  });
});

describe("static safety of the drawings", () => {
  it.each(["icons.tsx", "marks.ts"])("%s has no IO, timers or storage", (file) => {
    const source = readFileSync(resolve(process.cwd(), file), "utf8");
    for (const token of [
      "useEffect",
      "fetch(",
      "setTimeout",
      "setInterval",
      "localStorage",
      "addEventListener",
      "window.",
      "document.",
      "href=",
      "<script",
      "<image",
      "<foreignObject",
    ]) {
      expect(source.includes(token), token).toBe(false);
    }
  });
});
