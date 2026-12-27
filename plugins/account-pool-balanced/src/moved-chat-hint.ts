/** Once after a move: the agent starts without its memory of the chat. BB puts this before the first message of the new session. */
export const MOVED_CHAT_HINT = `The owner has moved this chat to another Antigravity account. The history of the agent stayed on the previous account, so you remember nothing of this chat, and the user knows that.
Before you answer, restore the context yourself:
1. Read the log of this thread: \`bb thread log --self\`.
2. Look at the files in the storage directory of this thread: \`$BB_THREAD_STORAGE\`.
3. If this thread has a role, read the card or the instructions of that role.
Then go on with the work. Do not repeat an action that the log shows as done. If something important is still unclear, ask.`;
