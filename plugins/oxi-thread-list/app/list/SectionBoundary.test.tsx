// @vitest-environment jsdom
import { render, screen, fireEvent } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SectionBoundary } from "./SectionBoundary.js";

it("keeps siblings mounted, records a safe reason and retries on request", () => {
  let broken = true;
  function Row() {
    if (broken) throw new TypeError("private row text");
    return <span>Recovered</span>;
  }
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    render(<><SectionBoundary><Row /></SectionBoundary><button>Other section</button></>);
    const sibling = screen.getByText("Other section");
    expect(log).toHaveBeenCalledWith("plugin_render_failure", {
      plugin: "oxi-thread-list", surface: "sidebar-section", reason: "type_error",
    });
    broken = false;
    fireEvent.click(screen.getByText("Retry"));
    expect(screen.getByText("Recovered")).toBeTruthy();
    expect(screen.getByText("Other section")).toBe(sibling);
  } finally {
    log.mockRestore();
  }
});
