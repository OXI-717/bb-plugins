import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./roles.css", import.meta.url), "utf8");
const BLUE = "light-dark(#2563eb, #60a5fa)";
const TEAL = "light-dark(#0d9488, #2dd4bf)";

function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing rule ${selector}`);
  return css.slice(start, css.indexOf("}", start));
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(foreground: string, background: string): number {
  const [light, dark] = [luminance(foreground), luminance(background)].sort(
    (left, right) => right - left,
  );
  return (light! + 0.05) / (dark! + 0.05);
}

describe("thread role accents", () => {
  it("declares the calm blue conductor and teal orchestrator tokens on the mark, header and menu", () => {
    const tokens = css.slice(0, css.indexOf("}"));
    for (const selector of [
      ".session-tree-role-mark,",
      ".session-tree-role-toggle,",
      ".session-tree-role-menu {",
    ]) {
      expect(tokens).toContain(selector);
    }
    expect(tokens).toContain(`--session-tree-conductor: ${BLUE};`);
    expect(tokens).toContain(`--session-tree-orchestrator: ${TEAL};`);
  });

  it("maps each role on a list mark to its own accent", () => {
    expect(rule('.session-tree-role-mark[data-thread-role="conductor"]')).toContain(
      "--session-tree-role: var(--session-tree-conductor);",
    );
    expect(rule('.session-tree-role-mark[data-thread-role="orchestrator"]')).toContain(
      "--session-tree-role: var(--session-tree-orchestrator);",
    );
  });

  it("paints the failed-thread dot with the role token", () => {
    expect(rule(".session-tree-role-dot")).toContain(
      "background-color: var(--session-tree-role);",
    );
  });

  it("colours the header trigger by role and keeps the destructive red on error", () => {
    expect(rule('.session-tree-role-toggle[data-thread-role="conductor"]')).toContain(
      "color: var(--session-tree-conductor);",
    );
    expect(rule('.session-tree-role-toggle[data-thread-role="orchestrator"]')).toContain(
      "color: var(--session-tree-orchestrator-text);",
    );
    expect(rule(".session-tree-role-toggle[data-error]")).toContain("color: var(--destructive");
    const toggle = rule(".session-tree-role-toggle");
    expect(toggle).toContain("height: 28px;");
    expect(toggle).toContain("white-space: nowrap;");
    const compact = rule('.session-tree-role-toggle[data-compact="true"]');
    expect(compact).toContain("width: 28px;");
    expect(compact).toContain("padding: 0;");
    expect(rule('.session-tree-role-toggle[data-compact="true"][data-error]')).toContain(
      "width: auto;",
    );
  });

  it("meets WCAG contrast on light and dark sidebars", () => {
    const light = "#fafafa";
    const dark = "#1f1f1f";
    // Text: conductor blue and the orchestrator label teal.
    expect(contrast("#2563eb", light)).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#60a5fa", dark)).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#0f766e", light)).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#2dd4bf", dark)).toBeGreaterThanOrEqual(4.5);
    // Non-text glyph: the orchestrator accent itself.
    expect(contrast("#0d9488", light)).toBeGreaterThanOrEqual(3);
    expect(css).toContain("--session-tree-orchestrator-text: light-dark(#0f766e, #2dd4bf);");
  });

  it("never declares the old amber accent", () => {
    expect(css).not.toMatch(/#b45309|#fbbf24|amber/i);
  });
});
