/**
 * The drawings of this plugin and the one way to compose them.
 *
 * Every mark is a static, opaque-black 24x24 SVG. It is used as an alpha
 * mask, so the color comes from the theme. Marks reached through the pool
 * carry the same "P" badge in the lower right corner.
 *
 * Geometry provenance is documented in THIRD_PARTY_NOTICES.md: the brand
 * marks are upstream BB (MIT) assets, the monograms, the letters and the
 * badge are local.
 */

/** Ready marks by the name used in the setting. */
const ART = {
  // Upstream BB (MIT): provider-acp icons/registry-antigravity-acp.svg
  antigravity:
    '<path transform="scale(1.5)" fill="#000" d="M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z"/>',
  // Upstream BB (MIT): provider-claude-code icons/claude-code.svg
  claude:
    '<path transform="scale(0.161)" fill="#000" d="M29.05 98.54L58.19 82.19L58.68 80.77L58.19 79.98H56.77L51.9 79.68L35.25 79.23L20.81 78.63L6.82 77.88L3.3 77.13L0 72.78L0.340004 70.61L3.3 68.62L7.54 68.99L16.91 69.63L30.97 70.6L41.17 71.2L56.28 72.77H58.68L59.02 71.8L58.2 71.2L57.56 70.6L43.01 60.74L27.26 50.32L19.01 44.32L14.55 41.28L12.3 38.43L11.33 32.21L15.38 27.75L20.82 28.12L22.21 28.49L27.72 32.73L39.49 41.84L54.86 53.16L57.11 55.03L58.01 54.39L58.12 53.94L57.11 52.25L48.75 37.14L39.83 21.77L35.86 15.4L34.81 11.58C34.44 10.01 34.17 8.69 34.17 7.08L38.78 0.820007L41.33 0L47.48 0.820007L50.07 3.07001L53.89 11.81L60.08 25.57L69.68 44.28L72.49 49.83L73.99 54.97L74.55 56.54H75.52V55.64L76.31 45.1L77.77 32.16L79.19 15.51L79.68 10.82L82 5.2L86.61 2.16L90.21 3.88L93.17 8.12L92.76 10.86L91 22.3L87.55 40.22L85.3 52.22H86.61L88.11 50.72L94.18 42.66L104.38 29.91L108.88 24.85L114.13 19.26L117.5 16.6H123.87L128.56 23.57L126.46 30.77L119.9 39.09L114.46 46.14L106.66 56.64L101.79 65.04L102.24 65.71L103.4 65.6L121.02 61.85L130.54 60.13L141.9 58.18L147.04 60.58L147.6 63.02L145.58 68.01L133.43 71.01L119.18 73.86L97.96 78.88L97.7 79.07L98 79.44L107.56 80.34L111.65 80.56H121.66L140.3 81.95L145.17 85.17L148.09 89.11L147.6 92.11L140.1 95.93L129.98 93.53L106.36 87.91L98.26 85.89H97.14V86.56L103.89 93.16L116.26 104.33L131.75 118.73L132.54 122.29L130.55 125.1L128.45 124.8L114.84 114.56L109.59 109.95L97.7 99.94H96.91V100.99L99.65 105L114.12 126.75L114.87 133.42L113.82 135.59L110.07 136.9L105.95 136.15L97.48 124.26L88.74 110.87L81.69 98.87L80.83 99.36L76.67 144.17L74.72 146.46L70.22 148.18L66.47 145.33L64.48 140.72L66.47 131.61L68.87 119.72L70.82 110.27L72.58 98.53L73.63 94.63L73.56 94.37L72.7 94.48L63.85 106.63L50.39 124.82L39.74 136.22L37.19 137.23L32.77 134.94L33.18 130.85L35.65 127.21L50.39 108.46L59.28 96.84L65.02 90.13L64.98 89.16H64.64L25.49 114.58L18.52 115.48L15.52 112.67L15.89 108.06L17.31 106.56L29.08 98.46L29.04 98.5L29.05 98.54Z"/>',
  // Upstream BB (MIT): provider-codex icons/codex.svg
  codex:
    '<path fill-rule="evenodd" fill="#000" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.8956zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/>',
  // Upstream BB (MIT): provider-acp icons/cursor.svg
  cursor:
    '<path fill="#000" d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"/>',
  // Upstream BB (MIT): provider-acp icons/registry-devin.svg
  devin:
    '<path transform="translate(1.49 0) scale(0.0802)" fill="#000" d="M1.84577e-10 100.797V38.6224C1.88813e-05 35.8899 1.45777 33.365 3.82414 31.9988L57.6539 0.920185C60.0203 -0.446051 62.9358 -0.446051 65.3022 0.920185L119.132 31.9988C121.498 33.3651 122.956 35.8899 122.956 38.6224V70.375C123.192 80.9262 128.769 91.103 138.577 96.7655C148.384 102.428 159.986 102.169 169.242 97.0979L196.74 81.2217C199.107 79.8554 202.022 79.8554 204.388 81.2217L258.218 112.3C260.585 113.667 262.042 116.191 262.042 118.924V181.081C262.042 183.814 260.585 186.339 258.218 187.705L204.388 218.783C202.022 220.15 199.107 220.15 196.74 218.783L169.464 203.036C160.173 197.847 148.465 197.536 138.579 203.244C128.772 208.906 123.195 219.083 122.959 229.634V261.378C122.959 264.111 121.501 266.635 119.135 268.002L65.3048 299.08C62.9384 300.447 60.0229 300.447 57.6566 299.08L3.82673 268.002C1.46036 266.635 0.00260562 264.111 0.00260562 261.378V199.221C0.0026245 196.488 1.46038 193.963 3.82675 192.597L57.6565 161.519C60.0229 160.152 62.9384 160.152 65.3048 161.519L92.8656 177.431C102.11 182.467 113.679 182.711 123.463 177.062C133.349 171.355 138.934 161.06 139.086 150.419C138.85 139.868 133.274 128.601 123.466 122.938C113.658 117.276 102.056 117.534 92.8007 122.606L65.1758 138.645C62.7991 140.025 59.8649 140.024 57.4894 138.642L3.80216 107.407C1.44816 106.038 -1.88809e-05 103.52 1.84577e-10 100.797Z"/>',
  // Upstream BB (MIT): provider-acp icons/registry-gemini.svg
  gemini:
    '<path fill="#000" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/>',
  // Upstream BB (MIT): provider-acp icons/registry-kimi-code.svg
  kimi:
    '<path fill="#000" d="M19.514 7.342C19.711 7.862 19.814 8.413 19.816 8.969C19.816 12.494 15.998 14.697 12.946 12.934C11.529 12.116 10.657 10.605 10.657 8.969C10.657 5.646 14.085 3.431 17.115 4.793C15.26 3.373 12.99 2.607 10.655 2.612C4.772 2.614 0.005 7.381 0 13.265C0.002 19.148 4.772 23.918 10.655 23.92C16.538 23.916 21.306 19.147 21.31 13.265C21.312 11.155 20.687 9.095 19.514 7.342ZM14.841 4.666C14.841 8.191 18.657 10.395 21.709 8.632C23.127 7.814 24 6.302 24 4.666C24 1.14 20.184-1.061 17.13 0.699C15.714 1.519 14.841 3.03 14.841 4.666"/>',
  // Upstream BB (MIT): provider-acp icons/opencode.svg
  opencode:
    '<g transform="translate(3.6 1.5) scale(0.07)"><path fill="#000" fill-opacity="0.45" d="M180 240H60V120H180V240Z"/><path fill="#000" d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z"/></g>',
  // Local monogram "ND", not an official logo.
  neuraldeep:
    '<path fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M2.8 20.5V4l7.4 15.5V3.5"/><path fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M13.8 3.5h3.2a5 8.5 0 0 1 0 17h-3.2z"/>',
  // Local monogram "Z", not an official logo.
  zai: '<path fill="none" stroke="#000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" d="M4.5 4.5h15L4.5 19.5h15"/>',
} as const;

/** Flat variants of wide marks: the badge must not hide the second letter. */
const POOL_ART: Partial<Record<MarkName, string>> = {
  neuraldeep:
    '<path fill="none" stroke="#000" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M2 11V2l7 9V2M13.6 2H17a4.5 4.5 0 0 1 0 9h-3.4z"/>',
};

export type MarkName = keyof typeof ART;
export const markNames = Object.keys(ART) as MarkName[];

export type Mark = { name: MarkName } | { letters: string };
export interface IconSpec {
  mark: Mark;
  /** The provider is reached through the pool: draw the badge. */
  pool: boolean;
}

/** One or two letters or digits. Nothing in them needs XML escaping. */
export const LETTERS = /^[\p{L}\p{N}]{1,2}$/u;

const POOL_BADGE =
  '<path fill="#000" fill-rule="evenodd" d="M15.8 13h5.4A2.8 2.8 0 0 1 24 15.8v5.4a2.8 2.8 0 0 1-2.8 2.8h-5.4a2.8 2.8 0 0 1-2.8-2.8v-5.4A2.8 2.8 0 0 1 15.8 13zM16.5 14.8v7.5h1.8v-2.3h1a2.6 2.6 0 0 0 0-5.2zM18.3 16.4h.8a1 1 0 0 1 0 2h-.8z"/>';
/** A gap around the badge keeps it apart from any mark under it. */
const BADGE_GAP =
  '<mask id="gap" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24"><path fill="#fff" d="M0 0h24v24H0z"/><rect x="11.4" y="11.4" width="14" height="14" rx="4.2" fill="#000"/></mask>';

function lettersArt(letters: string, pool: boolean): string {
  const two = [...letters].length === 2;
  // Two letters with the badge stand above it, a single one stays large.
  const [size, baseline, center] = !two
    ? [22, 20, 12]
    : pool
      ? [15, 11, 12]
      : [16, 17.8, 12];
  return `<text x="${center}" y="${baseline}" font-family="system-ui, sans-serif" font-size="${size}" font-weight="800" text-anchor="middle" fill="#000"${two ? ' textLength="23" lengthAdjust="spacingAndGlyphs"' : ""}>${letters}</text>`;
}

/** The complete SVG source of one icon. */
export function iconSvg({ mark, pool }: IconSpec): string {
  let art: string;
  // Two letters already leave the corner free; other marks step back from it.
  let raised = false;
  if ("letters" in mark) {
    if (!LETTERS.test(mark.letters)) {
      throw new Error("One or two letters or digits expected");
    }
    art = lettersArt(mark.letters, pool);
    raised = [...mark.letters].length === 2;
  } else {
    const poolArt = pool ? POOL_ART[mark.name] : undefined;
    art = poolArt ?? ART[mark.name];
    raised = poolArt !== undefined;
  }
  if (pool) {
    const body = raised ? art : `<g transform="scale(0.88)">${art}</g>`;
    art = `${BADGE_GAP}<g mask="url(#gap)">${body}</g>${POOL_BADGE}`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">${art}</svg>`;
}
