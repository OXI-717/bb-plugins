import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./conductor.css", import.meta.url), "utf8");
const BLUE = "light-dark(#2563eb, #60a5fa)";

function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing rule ${selector}`);
  return css.slice(start, css.indexOf("}", start));
}

describe("conductor accent", () => {
  it("uses the calm blue on the list mark and the header toggle", () => {
    expect(rule(".session-tree-conductor-mark")).toContain(`--session-tree-conductor: ${BLUE};`);
    expect(rule(".session-tree-conductor-toggle")).toContain(`--session-tree-conductor: ${BLUE};`);
  });

  it("never declares the old amber accent", () => {
    expect(css).not.toMatch(/#b45309|#fbbf24|amber/i);
  });

  it("paints the failed-thread dot with the conductor token", () => {
    expect(rule(".session-tree-conductor-dot")).toContain(
      "background-color: var(--session-tree-conductor);",
    );
  });

  it("keeps the destructive red on a failed header toggle", () => {
    expect(rule('.session-tree-conductor-toggle[data-error]')).toContain("color: var(--destructive");
  });
});
