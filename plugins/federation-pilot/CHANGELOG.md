# Changelog

## 0.2.26

- `federation_send` and `federation_stop` work again in BB 0.52. BB now reports an ordinary message as `unlabeled`, and the plugin refused every such message with `federation_origin_unverified`. Any other label is still refused.
- Threads with a parent can no longer send or stop. The plugin also refuses when BB does not say whether the thread has one.
- The first message of a new thread no longer authorizes a send or stop. Request the action in a later message of that thread.
- Permissions, limits and `requireApproval` are unchanged. The origin check does not replace `requireApproval`.

## 0.2.25

- Remote threads open again in BB 0.52 when the remote server runs an older BB. Federation adds the fields that this interface expects and older servers do not send: to threads, thread lists, the timeline and its live updates.
- Only absent fields are added. Values from the remote server, including `null` and fields unknown to the plugin, stay as they are. Answers of your own BB and error answers do not change.

## 0.2.24

- `allowAgentReads` now also applies to direct requests: the read proxy, saved images, live updates and `handoffSource`. The BB page and other plugins work as before.
- This is not authentication. To close a connection to every local process, omit `list` and `read` from its `permissions`.

## 0.2.23

Added Russian interface support alongside English, following the shared OXI language preference (`oxi-ui-language`) and the browser language. All user-facing texts in approval cards, remote thread attachments, remote machine listings, sidebar status labels, and visible server/proxy errors now switch immediately between Russian and English. Agent tools, CLI responses, logs, error codes, and connection/permission logic are unchanged.

## 0.2.22

Federation now starts in the browser when the server is slow. The page no longer waits for the first settings answer, which BB cancelled after 10 seconds with "The plugin couldn't start". Remote threads appear as soon as the answer arrives. A settings request without an answer is cancelled after 30 seconds and sent again. Permissions, messages, SSH and the server side are unchanged.

## 0.2.21

The plugin page has a short overview, its own icon instead of a lightning bolt and the **Experimental** tag. The description names messages from agents, which need a grant. Remote threads and connection states show a globe, BB had no icon with the old name. The plugin ID, settings and behavior are unchanged. The recommended stack moved to the README.

## 0.2.20

Coalesce repeated proxy failure warnings per remote server with bounded exponential backoff (15s to 300s), emit immediate notices on failure reason changes, preserve cooldown across probe-only retries while a read keeps failing, and log a single recovery summary with the suppressed count (#516).

## 0.2.19

Standardized English marketplace overview with Recommended Stack, category metadata, and search keywords (#476).

## 0.2.18

Remote machine listings now supply null route metadata, default lifecycle fields and `maxPermissionMode` so BB Settings → Machines stays stable without crashing on older peer data. Remote provider CLI checks now return an empty list instead of failing with 403 proxy errors, and the attach picker ships its compiled stylesheet so it follows the active BB theme.

## 0.2.17

The read CLI can now return the next saved event in bounded parts with `--limit 1 --event-part INDEX`. Readers can verify and reassemble a large event before advancing their position. Ordinary reads are unchanged.

## 0.2.16

Federated machine lists and detail views now supply null OS metadata when an older peer omits it. This prevents the BB 0.52 sidebar and Settings from crashing while rendering machine icons.
