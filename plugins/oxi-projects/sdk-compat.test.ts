import {expect, it, vi} from 'vitest';
import {insertIssueMention, registerThreadPanel} from './sdk-compat';

it('prefers an action tab with the same persisted id when both APIs exist', () => {
  const panel = {id:'detail', title:'Issue', icon:'Target', layout:'flush', component:()=>null} as const;
  const legacy = vi.fn();
  const tab = vi.fn();
  const slots = {threadPanelAction:legacy, experimental_tab:tab};
  registerThreadPanel(slots as unknown as Parameters<typeof registerThreadPanel>[0],panel);
  expect(tab).toHaveBeenCalledWith({...panel,context:{kind:'thread'},availability:'action'});
  expect(legacy).not.toHaveBeenCalled();
});

it('inserts the same issue pill exactly once on both composer generations', () => {
  const mention = {provider:'tracker', id:'42', label:'Example'};
  const insert = vi.fn();
  const insertMention = vi.fn();
  insertIssueMention({insert,insertMention},mention);
  expect(insert).toHaveBeenCalledExactlyOnceWith(mention);
  expect(insertMention).not.toHaveBeenCalled();
  insertIssueMention({insertMention},mention);
  expect(insertMention).toHaveBeenCalledExactlyOnceWith(mention);
});
