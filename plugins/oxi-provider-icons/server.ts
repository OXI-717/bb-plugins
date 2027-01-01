import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { extraIconsSchema } from "./extra-icons.js";
import { EXTRA_ICONS_PATH } from "./route.js";

const DESCRIPTION = [
  "Одна строка на провайдера: id, затем одна или две буквы либо готовый знак с @, затем слово pool, если он работает через пул.",
  "Новые значки видны после обновления страницы.",
  "/ One line per provider: its id, then one or two letters or a ready mark with @, then the word pool if it goes through the pool.",
  "Reload the page to see new icons.",
  "acp-example-one EX · acp-example-two @gemini pool",
].join(" ");

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    extraIcons: {
      type: "string",
      label: "Дополнительные значки / Extra icons",
      description: DESCRIPTION,
      experimental_multiline: true,
      experimental_schema: extraIconsSchema,
      default: "",
    },
  });

  // The app reads the list once, before BB publishes the icons.
  bb.http.route("GET", EXTRA_ICONS_PATH, async () => {
    const { extraIcons } = await settings.get();
    return Response.json({ extraIcons }, { headers: { "cache-control": "no-store" } });
  });
}
