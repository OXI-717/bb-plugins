// Compact buttons in a narrow thread header, shared by the OXI plugins. The
// source is shared/narrow-header.ts; plugins ship identical copies, and
// scripts/check-ui-language.mjs keeps them equal.
import { useLayoutEffect, useState } from 'react';

/**
 * Below this width of the thread header labels turn into icons. Measured in BB 0.52: the menu, the
 * pane buttons and the usual entries need about 770 px with the labels, which leaves the title of
 * the thread 125 px. Without the labels they need about 390 px.
 */
export const NARROW_HEADER_PX = 896;

/**
 * Tells a button in the thread header to show only its icon. BB reports a phone; an open side
 * panel can make the header just as narrow in a wide window. Give the returned ref to the button.
 *
 * Only the width of the header itself counts. BB sets it, the buttons do not, so an icon can never
 * bring its own label back. Outside a header the answer of BB stands alone.
 */
export function useCompactHeader(isCompactViewport: boolean): [compact: boolean, ref: (button: HTMLElement | null) => void] {
  const [button, setButton] = useState<HTMLElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  // Before the first paint, so a label does not flash.
  useLayoutEffect(() => {
    const header = button?.closest('header');
    if (!header) {
      setNarrow(false);
      return;
    }
    const measure = () => {
      const { width } = header.getBoundingClientRect();
      // A hidden header has no width and says nothing.
      if (width > 0) setNarrow(width < NARROW_HEADER_PX);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [button]);
  return [isCompactViewport || narrow, setButton];
}
