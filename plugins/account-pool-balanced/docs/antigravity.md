# Connecting an Antigravity account

An account of Google's official Antigravity client is connected from the settings page, without a terminal:
**Antigravity → Add account**. The client signs in on the machine where it will work, and Google's keys stay
there. Pooler neither sees nor stores them.

Everything else about these accounts (quotas, sessions, queues, moves of a chat) is in
[Official Antigravity processes](native-agy.md).

## Steps

1. **Machines.** Every machine of BB is listed. One without the command for these accounts says so and cannot be chosen;
   the page offers nothing to do by hand there.
2. **Network exit.** One for the account, the same on every machine. Only exits that are free on all chosen
   machines are offered. If there is none, the page says which account has each exit; a new one is added by the administrator
   of the servers.
3. **Sign-in on each machine, one after another.** The page gives the Google link and takes the code, or the address of the
   page that opens afterwards, whichever the client asks for. Google always asks which account to use.
4. **Check.** Sign-in, network, models and hooks. The first check with all four in order switches the account on
   on that machine.

The dialog can be closed at any step. **Add account** and the card of the account go on from the same place, and no second
account appears. A second machine can be added later over the same exit.

## Rules

- **Off until checked.** A new account is switched off on each machine until that machine passes its first check. Neither
  the switch in the card nor `bb pool native configure` goes around that. Later checks turn no switch.
- **One exit, one account.** The exit is the same on all machines of the account and no other account gets it. A machine
  that does not answer keeps the exits that it named last.
- **One email.** The second machine must be signed in with the same email, and no other account of the pool may have it.
- **Another email later.** When all machines that are switched on have the same new email, the account takes it. Its name follows only if
  that was the former email; a name of your own stays. While the machines differ, the card warns and nothing changes.
- **The exit belongs to the machine.** Pooler assigns no other exit to an account connected this way.
- A check runs only by its button and right after a sign-in or a repair, never on a schedule. The card shows its time.
- Removing the account removes its empty profiles. A signed-in profile stays on its machine and keeps its exit.

## The card

**Connection by machine** shows the four points for each machine and at most one button besides **Check**: **Sign in**,
**Sign in again** or **Repair**. It is open while something needs the owner, a missing command or client included. A machine
that only does not answer is no fault: a laptop may be asleep.

| State | Meaning |
|---|---|
| Connected the old way | The profile was made before this command. Here it can only be checked. |
| The client has been updated | Google's client renewed itself. Chats work. |
| The client is not signed by Google | Sign-in and chats are stopped on this machine. |
| The installer on the server repairs this | The command must not repair it by itself. The card offers only **Check**, to see whether it is done. |

## What the machine needs

The plugin calls one command, `oxi-agy-account`, at a fixed place: `/usr/local/bin`, otherwise `~/.local/bin` of the user
that runs BB. It is not part of this plugin. It answers in JSON and speaks version 2 of its contract:
`describe`, `create <id> --exit <exit id>`, `login <id> [--again]`, `check <id>`, `repair <id>` and `remove-empty <id>`.

The page can name only an account, one of the exits that the machine itself offers, and what was pasted. It sends no path, port,
variable or command. The command runs without a terminal, so nothing repeats what was pasted: it goes to the command's input and
is forgotten, neither stored nor logged nor repeated in an error. Without
`--again` a command that finds the account signed in may say so at once, and the page goes straight to the check. **Sign in again**
sends `--again`: the command always begins a new sign-in, and the former one works until it succeeds. The page compares the emails
and says when it is another one. Chats that are open stay with the former sign-in until they are opened again. `bb pool journal` records that a machine was connected, a sign-in and its outcome, and a repair.

Whatever keeps the client inside its exit is the work of the command on that machine. On a Mac it guards against
mistakes, not against a program that wants to get around it.

## The former sign-in

Earlier versions of Pooler could sign in to Google themselves, keep the tokens on the server and send the requests of
Antigravity through a gateway of their own, `/agy/v1beta`. That way is gone with its page, routes, `OXI_AGY_POOL_*` variables and code.
`bb pool account add --provider agy --login` no longer exists. An account signed in that way does not work any more:
remove it and connect it as above.
