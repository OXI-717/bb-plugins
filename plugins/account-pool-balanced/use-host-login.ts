import { useEffect, useRef, useState } from "react";
import type { HostLoginAnswer, HostLoginFailure, HostLoginProgress, HostLoginRefusal, HostLoginStart } from "./src/host-login-wire.js";

const PROGRESS_MS = 3_000;
/** Google said no to the account. Its page asks for the account anew each time. */
export const REFUSED_ACCOUNT: ReadonlySet<string> = new Set<HostLoginFailure>(["declined", "admin-blocked", "account-not-allowed", "no-access"]);

export interface HostLoginCalls {
  start: () => Promise<HostLoginStart>;
  progress: (loginId: string) => Promise<HostLoginProgress>;
  submit: (loginId: string, pasted: string) => Promise<HostLoginAnswer>;
  cancel: (loginId: string) => Promise<unknown>;
}

/** One sign-in of an official client on its machine: begins with the component that uses it and is cancelled with it.
 * `signedIn` runs before the end is shown; `already`: nobody had to sign in. */
export function useHostLogin(calls: HostLoginCalls, signedIn: (already: boolean) => Promise<void>) {
  const [attempt, setAttempt] = useState(0);
  const [step, setStep] = useState<Extract<HostLoginStart, { state: "started" }> | null>(null);
  const [failure, setFailure] = useState<HostLoginFailure | "unreachable" | null>(null);
  const [refusal, setRefusal] = useState<HostLoginRefusal | null>(null);
  const [pasted, setPasted] = useState("");
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  /** The machine had nothing to ask: its client is signed in. */
  const [already, setAlready] = useState(false);
  const access = useRef({ calls, signedIn }); access.current = { calls, signedIn };
  const busy = useRef(false);
  /** The sign-in that still waits on the machine. */
  const open = useRef<string | null>(null);
  const settle = async (answer: HostLoginAnswer, already = false) => {
    if (answer.state === "refused") return setRefusal(answer.reason);
    open.current = null;
    if (answer.state === "failed") { setStep(null); setFailure(answer.reason); }
    if (answer.state === "complete") { await access.current.signedIn(already); setDone(true); }
  };
  const settled = useRef(settle); settled.current = settle;
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (loginId: string) => void access.current.calls.cancel(loginId).catch(() => undefined);
    const watch = (loginId: string) => {
      timer = setTimeout(async () => {
        // The answer to a sent text tells more than this question.
        const progress = busy.current ? null : await access.current.calls.progress(loginId).catch(() => null);
        if (!live || open.current !== loginId) return;
        if (progress === null || progress.state === "waiting" || busy.current) return watch(loginId);
        await settled.current(progress);
      }, PROGRESS_MS);
    };
    setStep(null); setFailure(null); setRefusal(null); setPasted(""); setAlready(false);
    access.current.calls.start().then(answer => {
      if (!live) { if (answer.state === "started") cancel(answer.loginId); return; }
      if (answer.state === "failed") return setFailure(answer.reason);
      if (answer.state === "complete") { setAlready(true); return settled.current(answer, true); }
      open.current = answer.loginId;
      setStep(answer);
      watch(answer.loginId);
    }, () => { if (live) setFailure("unreachable"); });
    return () => {
      live = false; clearTimeout(timer);
      if (open.current) cancel(open.current);
      open.current = null;
    };
  }, [attempt]);
  const submit = async () => {
    const text = pasted.trim();
    if (!step || busy.current || !text) return;
    busy.current = true; setSending(true); setRefusal(null); setPasted("");
    await settle(await calls.submit(step.loginId, text).catch((): HostLoginAnswer => ({ state: "failed", reason: "no-answer" })));
    busy.current = false; setSending(false);
  };
  return { step, failure, refusal, pasted, sending, done, already, submit,
    paste: (text: string) => { setPasted(text); setRefusal(null); },
    again: () => setAttempt(attempt + 1) };
}
