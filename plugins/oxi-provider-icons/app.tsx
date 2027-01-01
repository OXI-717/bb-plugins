import type { ComponentType } from "react";
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { parseExtraIcons } from "./extra-icons.js";
import { createIcon, defaultIcons, type ProviderIconProps } from "./icons.js";
import { loadExtraIcons } from "./load-extra-icons.js";
import { ExtraIconsSection } from "./settings-section.js";

/**
 * Registers one agent-provider mark per known provider id, then the ones the
 * owner named in the setting.
 *
 * BB publishes the icons of a plugin after its content scripts have mounted,
 * so the script below can still add ids that are not known to the code. If
 * the setting cannot be read, the built-in icons of the plugin stay.
 */
export default definePluginApp((app) => {
  const overrides = new Map<string, ComponentType<ProviderIconProps>>();
  for (const [providerId, spec] of Object.entries(defaultIcons)) {
    const DefaultIcon = createIcon(spec);
    app.slots.experimental_providerIcon({
      providerKind: "agent",
      providerId,
      icon: (props: ProviderIconProps) => {
        const Icon = overrides.get(providerId) ?? DefaultIcon;
        return <Icon {...props} />;
      },
    });
  }

  app.contentScripts.register({
    id: "extra-icons",
    async mount({ pluginId, signal }) {
      const text = await loadExtraIcons(pluginId, signal);
      if (text === null) {
        if (!signal.aborted) {
          console.warn(`[${pluginId}] the extra icons could not be read; reload the page to try again`);
        }
        return;
      }
      for (const { providerId, ...spec } of parseExtraIcons(text).icons) {
        try {
          const icon = createIcon(spec);
          if (Object.hasOwn(defaultIcons, providerId)) overrides.set(providerId, icon);
          else app.slots.experimental_providerIcon({ providerKind: "agent", providerId, icon });
        } catch (error) {
          console.warn(`[${pluginId}] no icon for "${providerId}": ${String(error)}`);
        }
      }
    },
  });

  app.slots.settingsSection({ id: "extra-icons", component: ExtraIconsSection });
});
