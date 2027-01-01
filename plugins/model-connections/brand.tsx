import { experimental_ProviderIcon as ProviderIcon } from "@get-bb/plugin-sdk/app";

/** The icon that BB itself shows, including one that another plugin registers. */
export function Brand({
  id,
  logoUrl,
  icon,
}: {
  id: string;
  logoUrl: string | null;
  icon: string;
}) {
  return (
    <span className="mc-brand" aria-hidden="true">
      <ProviderIcon
        providerKind="agent"
        provider={{ id, logoUrl, icon: { glyph: icon } }}
        className="mc-icon"
      />
    </span>
  );
}
