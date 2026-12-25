// Walks through the steps of a board scene in jsdom.
import {act, fireEvent} from '@testing-library/react';
import type {Step} from './board-scenes';

export const settle = async (ms = 0) => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(done => setTimeout(done, ms)); }); };
const label = (element: Element) => (element.getAttribute('aria-label')
  || (element.id && document.querySelector(`label[for="${element.id}"]`)?.textContent) || element.textContent || '').trim();
const find = (selector: string, name: RegExp) => {
  const elements = [...document.querySelectorAll(selector)];
  const found = elements.find(element => name.test(label(element)));
  if (!found) throw new Error(`No ${selector} named ${name}: ${elements.map(label).join(' | ')}`);
  return found;
};
/** The creation form asks for its fields 220 ms after the tracker is known. */
const formDelay = 80;
export async function walk(steps: readonly Step[]) {
  for (const step of steps) {
    if (Array.isArray(step)) fireEvent.change(find('input, textarea', step[0]), {target: {value: step[1]}});
    else {
      const button = find('button, [role^="menuitem"]', step);
      // A menu opens on the press itself, everything else on the click.
      fireEvent.pointerDown(button, {button: 0});
      fireEvent.click(button);
    }
    await settle();
    if (document.querySelector('[role="dialog"] form')) await settle(formDelay);
  }
}
