"""Check the built restart confirmation in headless Chromium and save screenshots."""
import argparse
import functools
import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

LABEL = "Перезапустить сессию"
VIEWPORTS = {"desktop": {"width": 880, "height": 560}, "phone": {"width": 390, "height": 760}}


def settle(page):
    page.wait_for_function("""() => document.getAnimations()
      .every(animation => animation.playState === 'finished')""")


def inspect(page, url, theme, size, output):
    page.goto(f"{url}/?theme={theme}")
    page.get_by_role("button", name="Действия треда").click()
    item = page.get_by_role("menuitem", name=LABEL)
    item.wait_for()
    settle(page)
    page.screenshot(path=output / f"restart-menu-{size}-{theme}.png", animations="disabled")
    item.click()

    dialog = page.get_by_role("dialog")
    dialog.get_by_text("Дочерние треды, история переписки и привязки сохранятся.", exact=False).wait_for()
    checkbox = dialog.get_by_role("checkbox", name="Сразу попросить восстановить контекст")
    assert checkbox.get_attribute("aria-checked") == "false"
    settle(page)
    colors = dialog.evaluate("""panel => {
      const css = getComputedStyle(panel);
      const canvas = document.createElement('canvas').getContext('2d');
      function rgba(value) {
        canvas.clearRect(0, 0, 1, 1);
        canvas.fillStyle = value;
        canvas.fillRect(0, 0, 1, 1);
        return [...canvas.getImageData(0, 0, 1, 1).data];
      }
      const box = panel.getBoundingClientRect();
      return {surface: rgba(css.backgroundColor), text: rgba(css.color),
        border: rgba(css.borderTopColor), borderWidth: css.borderTopWidth,
        overlay: rgba(getComputedStyle(panel.previousElementSibling).backgroundColor),
        scheme: getComputedStyle(document.documentElement).colorScheme,
        overflow: box.left < 0 || box.right > innerWidth || panel.scrollWidth > panel.clientWidth};
    }""")
    assert colors["scheme"] == theme, colors
    assert colors["surface"][3] == 255 and colors["text"][3] == 255, colors
    assert abs(colors["surface"][0] - colors["text"][0]) > 120, colors
    assert not colors["overflow"], colors
    for name in ("Отмена", LABEL):
        button = dialog.get_by_role("button", name=name)
        box = button.bounding_box()
        assert box and box["width"] > 0 and box["x"] + box["width"] <= page.viewport_size["width"], (name, box)
    page.screenshot(path=output / f"restart-dialog-{size}-{theme}.png", animations="disabled")

    dialog.get_by_role("button", name=LABEL).click()
    busy = dialog.get_by_role("button", name="Перезапускаем…")
    busy.wait_for()
    assert busy.is_disabled()
    page.screenshot(path=output / f"restart-busy-{size}-{theme}.png", animations="disabled")
    page.get_by_text("Сессия перезапущена, контекст очищен.").wait_for()
    assert not dialog.is_visible()
    settle(page)
    page.screenshot(path=output / f"restart-done-{size}-{theme}.png", animations="disabled")
    return colors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--chromium")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    handler = functools.partial(SimpleHTTPRequestHandler, directory=Path(__file__).parent / "dist")
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as runtime:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = runtime.chromium.launch(executable_path=args.chromium)
        colors = {}
        for size, viewport in VIEWPORTS.items():
            for theme in ("light", "dark"):
                page = browser.new_page(viewport=viewport, color_scheme=theme, locale="ru-RU")
                colors[f"{size}-{theme}"] = inspect(
                    page, f"http://127.0.0.1:{server.server_port}", theme, size, args.output)
                page.close()
        browser.close()
        server.shutdown()
    print(json.dumps(colors, indent=2))


if __name__ == "__main__":
    main()
