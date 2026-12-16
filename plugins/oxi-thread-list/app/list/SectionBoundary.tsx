import { Component, type ReactNode } from "react";

// BB owns the whole-list fallback. Isolate a single section so siblings stay usable.
export class SectionBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error("plugin_render_failure", {
      plugin: "oxi-thread-list",
      surface: "sidebar-section",
      reason: error instanceof TypeError ? "type_error" : "render_error",
    });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="status" className="p-2 text-sm">
        Section unavailable.{" "}
        <button type="button" className="underline" onClick={() => this.setState({ failed: false })}>
          Retry
        </button>
      </div>
    );
  }
}
