import type { ComponentType, CSSProperties } from "react";
import { iconSvg, type IconSpec } from "./marks.js";

/**
 * Theme-aware provider marks for `slots.experimental_providerIcon`.
 *
 * Every mark follows the native BB provider-icon pattern: a host-sized
 * `span` painted through an inline CSS alpha-mask. The geometry lives in an
 * encoded data-URI SVG with explicit intrinsic size, so the span never
 * contributes an oversized intrinsic/max-content width to the host's
 * `min-w-max` wrappers; `pointer-events: none` keeps every pixel of the mark
 * transparent to hit-testing. Color comes from `currentColor` on the span.
 */

export interface ProviderIconProps {
  className?: string;
}

/**
 * Turn an inline SVG source into a CSS `url()` data-URI reference.
 * `encodeURIComponent` escapes quotes, `<`, `>` and `#`, so the result is
 * safe both as a CSS string token and as a data-URI payload.
 */
function maskUrl(svg: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** Both standard and `-webkit-` longhands are set for engine compatibility. */
function maskSpanStyle(svg: string): CSSProperties {
  const mask = maskUrl(svg);
  return {
    display: "inline-block",
    backgroundColor: "currentColor",
    pointerEvents: "none",
    maskImage: mask,
    WebkitMaskImage: mask,
    maskRepeat: "no-repeat",
    WebkitMaskRepeat: "no-repeat",
    maskPosition: "center",
    WebkitMaskPosition: "center",
    maskSize: "contain",
    WebkitMaskSize: "contain",
  };
}

/** The component BB draws for one icon. The style is computed once. */
export function createIcon(spec: IconSpec): ComponentType<ProviderIconProps> {
  const style = maskSpanStyle(iconSvg(spec));
  return function ProviderMark({ className }: ProviderIconProps) {
    return <span className={className} aria-hidden="true" style={style} />;
  };
}

/**
 * The icons drawn without any setting. Only these public-safe ids are
 * claimed: built-in providers (`codex`, `claude-code`, `acp-cursor`,
 * `acp-antigravity`) and unknown ids keep the host's own artwork unless the
 * owner names them in the setting. The Google AI Ultra provider signs in
 * directly, so it has no pool badge.
 */
export const defaultIcons = {
  "acp-agy": { mark: { name: "antigravity" }, pool: true },
  "acp-oxi-google-ultra": { mark: { name: "gemini" }, pool: false },
  "acp-opencode-kimi": { mark: { name: "kimi" }, pool: true },
  "acp-oxi-cursor": { mark: { name: "cursor" }, pool: true },
  "acp-oxi-devin-pool": { mark: { name: "devin" }, pool: true },
  "acp-opencode-go": { mark: { name: "opencode" }, pool: true },
  "acp-opencode-zai": { mark: { name: "zai" }, pool: true },
  "acp-opencode-neuraldeep": { mark: { name: "neuraldeep" }, pool: true },
} as const satisfies Record<string, IconSpec>;
