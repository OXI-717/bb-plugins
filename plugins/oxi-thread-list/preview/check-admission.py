"""Check the built admission dialog in headless Chromium and save both theme screenshots."""
import argparse
import functools
import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright


def inspect(page, url, theme, output):
    page.goto(f"{url}/?theme={theme}")
    page.get_by_role("button", name="Действия треда").click()
    page.get_by_role("menuitem", name="Проверить допуск исполнителя").click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_text("Pooler проверил и освободил допуск этого треда.").wait_for()
    page.wait_for_function("""() => [...document.querySelector('[role=dialog]').getAnimations()]
      .every(animation => animation.playState === 'finished')""")
    colors = dialog.evaluate("""panel => {
      const css = getComputedStyle(panel);
      const canvas = document.createElement('canvas').getContext('2d');
      function rgba(value) {
        canvas.clearRect(0, 0, 1, 1);
        canvas.fillStyle = value;
        canvas.fillRect(0, 0, 1, 1);
        return [...canvas.getImageData(0, 0, 1, 1).data];
      }
      const backdrop = panel.previousElementSibling;
      return {surface: rgba(css.backgroundColor), text: rgba(css.color),
        border: rgba(css.borderTopColor), borderWidth: css.borderTopWidth,
        overlay: rgba(getComputedStyle(backdrop).backgroundColor),
        scheme: getComputedStyle(document.documentElement).colorScheme};
    }""")
    assert colors["scheme"] == theme, colors
    assert colors["surface"][3] == 255 and colors["text"][3] == 255, colors
    assert colors["border"][3] and colors["borderWidth"] != "0px", colors
    assert 0 < colors["overlay"][3] < 255, colors
    assert abs(colors["surface"][0] - colors["text"][0]) > 120, colors

    page.screenshot(path=output / f"admission-{theme}.png", animations="disabled")
    # Change what lies directly behind the open modal. Its rendered interior
    # must stay pixel-identical, including where the title and message appear.
    box = dialog.bounding_box()
    clip = dict(x=box["x"]+8, y=box["y"]+8, width=box["width"]-16, height=box["height"]-16)
    dialog.evaluate("""panel => {
      const backdrop = panel.previousElementSibling;
      const underlay = document.createElement('div');
      Object.assign(underlay.style, { position:'fixed', inset:'0',
        zIndex:getComputedStyle(backdrop).zIndex, background:'lime' });
      underlay.id = "preview-underlay";
      backdrop.before(underlay);
    }""")
    before = page.screenshot(clip=clip, animations="disabled")
    page.locator("#preview-underlay").evaluate("el => el.style.background = 'magenta'")
    assert page.screenshot(clip=clip, animations="disabled") == before
    dialog.get_by_role("button", name="Закрыть").click()
    assert not dialog.is_visible()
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
        for theme in ("light", "dark"):
            page = browser.new_page(viewport={"width": 880, "height": 520}, color_scheme=theme, locale="ru-RU")
            colors[theme] = inspect(page, f"http://127.0.0.1:{server.server_port}", theme, args.output)
            page.close()
        browser.close()
        server.shutdown()
    assert colors["light"]["surface"][0] > colors["dark"]["surface"][0] + 120
    assert colors["dark"]["text"][0] > colors["light"]["text"][0] + 100
    print(json.dumps(colors, indent=2))


if __name__ == "__main__":
    main()
