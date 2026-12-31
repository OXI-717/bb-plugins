# Changelog

## 0.1.59

- VPN Guard recognizes Happ also when the BB host daemon on the Mac runs as a system service. macOS shows such a daemon no VPN services, so a connected Happ was reported as `invalid_evidence`. When the list of services is empty, Guard now checks in the kernel that the tunnel process of Happ itself holds the tunnel with the default route and that macOS marks this tunnel as an active VPN. The checks of provider networks, IPv6 and changes during the reading, and all time limits, are the same. Where the list names services, nothing changes. INCY and Tailscale work as before.

## 0.1.58

- A failure of the automation controller is written to the log when it begins, not on every attempt. Before, a controller machine that was switched off wrote two lines a minute until it came back. A new line appears when the machine, the executable, the stage, the action or the category changes. A failure of the controller itself that lasts longer than 30 seconds gets one more line with `stage=confirmed`, and the end of a failure is written as `controller_available`. Refusals and holds that could not be completed are still named every time they begin.
- A controller machine that BB lists as not connected has its own category, `host_offline`, so monitoring can tell it from a broken controller. The pace of the attempts, the error in the panel and the event journal have not changed.

## 0.1.57

- VPN Guard recognizes Happ on macOS. Its VPN service must be connected and carry the default route, and its tunnel process must run. Happ can send chosen networks past the tunnel, so Guard also reads the route table and refuses when a known network of Anthropic, OpenAI, xAI or Google is among them, or when IPv6 goes out past the tunnel. Rules by domain inside Happ cannot be seen from outside; the documentation lists this and the other limits. INCY, Tailscale and all time limits work as before.

## 0.1.56

- New `networkDecisionV6` for Account Pooler 0.4.189. For a direct machine it answers from the policy without reading the machine, because Pooler reads the same record right after every answer and refuses if the machine is not connected. Any other caller gets the check with the read, as in V5. The answers for machines that require VPN and all time limits stay the same. The earlier methods have not changed.

## 0.1.55

- A finished check leaves nothing on the signals that live as long as the plugin. Before, every check left records there until the next update or restart. They took memory and made every full garbage collection of BB longer. A changed policy, a stop of the plugin and all time limits end a check as before. Account Pooler 0.4.182 does the same for its requests.

## 0.1.54

- An update releases the previous version from the memory of the BB server also when BB goes on using a connection that was opened for it.

## 0.1.53

- VPN Guard keeps a log of everything that releases or weakens protection: a released manual block, the switch to Observe, a machine that is no longer protected or goes out directly, native plugins enabled again, and changes to the hold of schedules. An entry says when it happened, what changed and who asked for it. The author is a fact only when it is another plugin; a thread or a command is shown as the client reported it, and the page cannot be told from other BB clients. The page shows the latest entries in Russian and English, and `bb vpn-guard status` returns them as `changes`. There are no new notifications (#641).
- Other plugins can still read and strengthen protection, but Guard no longer lets them release or weaken it. The page, the commands and all time limits work as before (#641).

## 0.1.52

- A check of a machine that requires VPN asks for the pool policy and the machine at the same time instead of one after the other, so it is less likely to run out of time on a busy server. In a test with a server blocked for 0.6 seconds at every step it took 3.6 seconds instead of 5.4. The VPN is still read last, and only when the policy allows the check and the machine is there. The order of refusals and all time limits stay the same, and no answer is kept longer than before. Account Pooler does not have to be updated (#626).

## 0.1.51

- An open panel follows a language chosen in another OXI plugin or in another tab at once, without a reload (#605).
- The navigation entry uses an icon that BB has (#602).

## 0.1.50

- A check of a direct machine whose caller left before the time was over no longer writes `VPN Guard late check`. Real late checks are still logged. No decision and no time limit changes (#600).

## 0.1.49

- The panel opens in the language of the browser: Russian for a Russian browser and English for any other. A choice made with the RU/EN switch goes first and is remembered, and a choice saved by an earlier version is kept. The choice is stored under one key that other OXI plugins will share. Admission, host and server behaviour is unchanged (#590).

## 0.1.48

- The GitHub link of the panel is now a quiet line in the description under the title, in the style of BB's own Source block, and no longer a footer. The plugin page in BB has a short overview, its own shield icon instead of a name BB does not know, and no screenshots; installation and companion plugins are described in the README. Admission, host and server behaviour is unchanged.

## 0.1.47

- When a machine does not answer Guard for three seconds, Guard asks it once more instead of refusing every check that waits for the first answer. A refusal, a manual block or a policy change still wins at once, and the time limits stay the same: 30 seconds for a machine that requires VPN. The log now says where a late check had waited, one line per series and step, without the name of the machine. Account Pooler does not have to be updated (#585).

## 0.1.46

- For a direct machine, "could not check in time" is now told apart from a refusal, so Account Pooler does not cut off open responses because of a short stall of the BB server. The log names the cause: the check was late, reading the machine list failed, or the machine is not connected. Manual blocks, other refusals and machines that require VPN work as before. The full effect needs Account Pooler 0.4.164; the two plugins can be updated in any order (#569).

## 0.1.45

- Add one plain link to the plugin repository on GitHub below the last section of the panel, in Russian and English. It opens only on click; the panel makes no requests to GitHub. Admission, host and server behaviour is unchanged.

## 0.1.44

- Let routine background automation `status` checks rest after slow controller responses (`min(60 s, 2 × duration)`, keeping the normal 5 s loop for fast responses) and stop ordinary reconcile ticks from queuing an immediate back-to-back check while a routine check is still running (#523).
- Keep protection holds, hold releases, operator pause/resume actions, pending recoveries, settings updates, and VPN state transitions immediate without waiting for idle rest (#523).

## 0.1.43

- Replace the single 30-second controller timeout with action-scoped budgets (`status` 90 s, `hold`/`pause` 75 s, `release` 30 s, `resume` 150 s, plus 5 s host RPC headroom) so slow schedule recoveries finish instead of terminating mid-run (#513).
- Preempt in-flight `status`, `release`, and `resume` calls immediately when a protection hold or explicit pause is needed, while never interrupting active holds or pauses (#513).
- Parse `oxi-auto/protection-error/1` strictly into eight bounded refusal codes instead of opaque `controller_unavailable`, keep refusal reasons visible in the panel during retries, reuse the fresh `status` snapshot within the same coordination pass, and apply bounded exponential backoff (`6×5 s → 10 s → 20 s → 40 s → 60 s`) to repeated non-hold failures (#513).

## 0.1.41

Standardized English marketplace overview (under 4000 chars with HTTPS links), English README cleanup, category metadata, and search keywords (#476).

## 0.1.40

- Routine active polls no longer write one debug line each. Quick allowed polls that repeat the machine's previous decision appear in one `VPN Guard poll summary` line per minute of activity, so rotated logs keep a longer history. Denials, decision changes and polls that spend at least 250 ms before entry or in the handler still log immediately. Admission decisions are unchanged (#462).
- Update `zod` to 4.6.6 (#462).

## 0.1.39

- Standard V4 checks now allow up to four seconds for policy, host and VPN evidence. Active task polls can use the remaining deadline up to 7.5 seconds, including on machines that require VPN. Dispatch and V3 retain their 2.5-second limit (#452).
- The injected VPN Guard skill now declares the required description. Manifest tests validate the metadata of all injected skills (#449).

## 0.1.38

- Direct-host V2/V4 checks and native Antigravity admission now verify the exact target with `hosts.get` without falling back to `hosts.list` or caching decisions (#442).
- Add opt-in `networkDecisionV4Poll` for active Antigravity task leases (capped at 7.5 seconds for direct checks and 2.5 seconds for VPN-required checks) with bounded check-ID and budget diagnostics, while keeping `networkDecision`, `networkDecisionV2`, `networkDecisionV3` and `networkDecisionV4` schemas unchanged (#442).
- Report catalog point-lookup timeouts distinctly as `timeout` and cancel in-flight checks immediately when VPN policy changes (#442).

## 0.1.37

- For enforced direct dispatch, Guard now checks the target with `hosts.get` instead of waiting for the host list. Dispatch waits unless the exact target is active and connected. A transient wait triggers one quick queue recheck (#436).
- Concurrent VPN checks for the same machine and policy share a pending `readState` call. Each check keeps its own deadline and verifies freshness independently. Status polling skips disconnected machines (#436).

## 0.1.36

- Native AGY V4 checks now look up the executor directly with `hosts.get`. Concurrent checks for the same machine and policy can share a pending lookup. Only a recognized transport failure without a server response allows a fallback to `hosts.list` within the original deadline (#432).
- Guard requires an active, connected executor and still checks fresh VPN evidence where required. A cancelled check leaves the shared lookup running only while other callers need it (#432).

## 0.1.35

- Concurrent checks can share a pending machine list lookup started up to one second earlier. Guard skips redundant target lookups when the timer runs late or too little time remains. Completed reads and decisions are never cached (#420).
- Only V4 checks on explicitly direct machines can wait up to four seconds for a connected catalog entry. VPN-required checks, dispatch and V3 retain the 2.5-second deadline. Evidence freshness and policy checks are unchanged (#420).

## 0.1.34

- Skip status RPCs to disconnected machines and show them as unavailable.
- Allow one shared target lookup when the machine list stalls inside the admission deadline. Retain the VPN evidence and policy checks.
- Record timer delay, deadline overrun, target role and shared lookups in slow admission logs without changing the V4 response.

## 0.1.33

- Accept complete, fresh VPN Guard evidence for INCY Network Extension's dynamic `utun` interfaces instead of requiring only the legacy `utun244`. Probe freshness, epoch identity, core PID and all other fail-closed checks are unchanged.

## 0.1.32

- Share one in-progress machine-list read and one `readState` per host between concurrent admissions: native V3/V4, `message.dispatch`, V2 and status (#399). A check joins only a read of the same policy generation that started at most 250 ms earlier and runs at least as long as its own budget.
- Never keep a completed read, evidence or decision (#399). The next check after a finished read reads again. Every check judges evidence freshness itself and keeps its own budget and cancellation; a cancelled check never cancels the others. A shared read is cancelled and settled when its last caller leaves, on its own deadline or on plugin disposal, even if the SDK ignores the abort signal.
- Add `networkDecisionV4`: the V3 decision plus optional `hostConfirmed` and `timings` (#399). `hostConfirmed: true` appears only when the check's own machine-list read saw the host connected. `timings` holds monotonic durations for pool policy, machine list, the `readState` round trip and `readState` execution on the target host, and marks which reads were joined. On timeout or cancellation the measured stages, `stageAtTimeout` and `stageElapsedMs` are kept and `hostConfirmed` is never reported. Admissions slower than 1 second log these timings at debug level with the check ID, without the host ID or evidence.
- Compatibility: `networkDecisionV3` and V2 keep their exact shapes. `readState` reports optional host-side execution time; older host workers omit it (reported as `null`) and older servers strip it.
