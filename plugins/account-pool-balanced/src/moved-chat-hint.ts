import type { NativeMoveCause } from './native-accounts.js';

const hint = (moved: string) => `${moved} The history of the agent stayed on the previous account, so you remember nothing of this chat, and the user knows that.
Before you answer, restore the context yourself:
1. Read the log of this thread: \`bb thread log --self\`.
2. Look at the files in the storage directory of this thread: \`$BB_THREAD_STORAGE\`.
3. If this thread has a role, read the card or the instructions of that role.
Then go on with the work. Do not repeat an action that the log shows as done. If something important is still unclear, ask.`;
/** Once after a move: the agent starts without its memory of the chat. BB puts this before the first message of the new session. */
export const MOVED_CHAT_HINT = hint('The owner has moved this chat to another Antigravity account.');
const BECAUSE: Record<NativeMoveCause, string> = {
  closed: 'its previous one is switched off or closed to this project',
  quota: 'the limit of its previous one is used up',
  schedule: 'its previous one is outside its working hours',
};
/** `by`: the owner, or the reason why Pooler has moved the chat itself. */
export const movedChatHint = (by: 'owner' | NativeMoveCause): string => by === 'owner' ? MOVED_CHAT_HINT :
  hint(`Account Pooler has moved this chat to another Antigravity account, because ${BECAUSE[by]}.`);
