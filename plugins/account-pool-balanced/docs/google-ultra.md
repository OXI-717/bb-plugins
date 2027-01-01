# Google AI Ultra in OpenCode

Google lets the Ultra plan be used in OpenCode as a pilot until January 9, 2027.
Pooler offers the sign-in, the sign-out and the list of allowed projects on its
page. It does not route the requests: OpenCode sends them straight to Google, and
they appear in no quota, journal or limit of the pool.

The section **Google AI Ultra** appears below the Antigravity accounts when a
connected machine has the `opencode-route` command with the
`opencode-google-ultra` profile. Without it the section is absent.

## Sign in

1. Press **Sign in** and wait for the link, usually about ten seconds.
2. Open the Google page and choose the account with the Ultra subscription.
3. Google then opens an address that starts with `http://127.0.0.1`. The page does
   not load, because it points at the machine of the client. Copy the whole address
   from the address bar and paste it into the window.

The link lives for ten minutes. **Cancel**, closing the window and the end of the
time stop the client on the machine. Google asks for a new sign-in every seven
days; the section shows the date. That date is counted from the sign-in, Google
does not report it.

Google promises the pilot to personal `@gmail.com` accounts. An address on another
domain is not blocked: the page warns that Google may refuse it.

A refusal is shown with its reason: the administrator of the domain does not allow
the client, Google does not let the account in, access was not allowed, or the
sign-in went through without access to the plan. **Sign in with another account**
starts anew. Nothing has to be cleaned up before: the newest sign-in counts.

Some refusals stay on the Google page and never return. Then the reason is only
there. Whether the subscription itself is accepted, Google shows on the first
request in OpenCode; Pooler does not see that answer.

## Allowed projects

OpenCode starts this plan only in the projects switched on here, each by itself.
Google may read prompts and code of these projects and train models on them, so
switch on only projects without an NDA. Nothing is allowed by default, and then the
model does not start. In a new chat of an allowed project choose
**Google AI Ultra · Direct**. A project that was
removed from BB stays in the list until it is switched off.

A damaged list, or one that other users of the machine can open, is reported and
left alone: OpenCode refuses such a list too.

## What Pooler sees

- The sign-in runs in the installed client on its machine, which also keeps the
  tokens. Pooler reads the e-mail address and the time of the sign-in, never a token.
- The pasted address goes to the waiting client and is not stored or logged. It must
  be `http`, have the host, port and path of the link and carry its `state`.
- The page can choose a machine and a project. It cannot pass a command, a path or an
  environment variable.
- `bb pool journal` records sign-ins, sign-outs and changes of the list, without the
  address.
- Nothing is shared with the profiles, tokens or addresses of Antigravity accounts.
