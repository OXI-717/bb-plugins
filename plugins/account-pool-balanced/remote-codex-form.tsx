import { useState } from "react";
import type { RemoteCodexInput, RemoteCodexStatus } from "./src/rpc.js";
import { Button } from "./ui/components/ui/button";
import { AccountSettingsStyle } from "./account-settings-style";
import { useCopy } from "./use-copy";

type Props = {
  state: RemoteCodexStatus;
  save: (input: RemoteCodexInput) => Promise<null>;
};

export function RemoteCodexForm(props: Props) {
  // A server restart may change the destination while a credential is being typed.
  return <CredentialForm key={JSON.stringify(props.state.pin)} {...props} />;
}

function CredentialForm({ state, save }: Props) {
  const t = useCopy();
  const [pending, setPending] = useState(false);
  const [configured, setConfigured] = useState(state.configured);
  const [result, setResult] = useState<"saved" | "error" | null>(null);
  const [filled, setFilled] = useState(false);
  const { pin } = state;
  if (!pin) return <p role="alert" className="py-3 text-sm text-destructive-text">
    {t.remoteCodex.blocked}
  </p>;
  return <form className="pool-settings pool-settings-section" autoComplete="off" onSubmit={async event => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("clientToken") as HTMLInputElement;
    const token = field.value.trim();
    field.value = "";
    setFilled(false);
    if (!token || pending) return;
    setPending(true);
    setResult(null);
    try {
      await save({ ...pin, token });
      setConfigured(true);
      setResult("saved");
    } catch { setResult("error"); }
    finally { setPending(false); }
  }}>
    <AccountSettingsStyle />
    <div>
      <h3 className="pool-settings-heading">{t.remoteCodex.title}</h3>
      <p className="text-sm [overflow-wrap:anywhere]">{pin.url}</p>
      <p className="pool-settings-help [overflow-wrap:anywhere]">{t.remoteCodex.projectAndMachine(pin.projectId, pin.hostId)}</p>
    </div>
    <p className="pool-settings-help">{t.remoteCodex.help}</p>
    <label className="pool-settings-field">{t.remoteCodex.clientToken}
      <input className="pool-settings-control pool-settings-wide" name="clientToken" type="password"
        autoComplete="new-password" maxLength={256} disabled={pending}
        onChange={event => { setFilled(!!event.target.value.trim()); setResult(null); }} />
    </label>
    <div><Button type="submit" disabled={!filled || pending}>
      {pending ? t.common.savingFirst : configured ? t.remoteCodex.replaceToken : t.remoteCodex.saveToken}
    </Button></div>
    {result === "saved" && <p role="status">{t.remoteCodex.saved}</p>}
    {result === "error" && <p role="alert" className="pool-settings-error">{t.remoteCodex.saveError}</p>}
  </form>;
}
