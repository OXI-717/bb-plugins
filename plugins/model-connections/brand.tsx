import { experimental_ProviderIcon as ProviderIcon } from "@get-bb/plugin-sdk/app";

export function Brand({
  id,
  mark,
  logoUrl,
  icon,
}: {
  id: string;
  mark: string | null;
  logoUrl: string | null;
  icon: string;
}) {
  return (
    <span className="mc-brand" aria-hidden="true">
      {mark ? (
        <span className="mc-mark">{mark}</span>
      ) : (
        <ProviderIcon
          providerKind="agent"
          provider={{ id, logoUrl, icon: { glyph: icon } }}
          className="mc-icon"
        />
      )}
    </span>
  );
}
