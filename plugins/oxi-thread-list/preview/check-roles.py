"""Check the built thread-role marks and header menu in headless Chromium and save screenshots."""
import argparse
import functools
import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

VIEWPORTS = {"desktop": {"width": 880, "height": 900}, "phone": {"width": 390, "height": 900}}
ACCENTS = {
    "light": {"conductor": [37, 99, 235], "orchestrator": [13, 148, 136]},
    "dark": {"conductor": [96, 165, 250], "orchestrator": [45, 212, 191]},
}
# thread id -> (role, state) for the six list states in preview/entry.tsx.
ROWS = {
    "thr_docs": (None, None),
    "thr_mobile": ("orchestrator", "accent"),
    "thr_site": ("conductor", "accent"),
    "thr_orch_failed": ("orchestrator", "alert"),
    "thr_cond_failed": ("conductor", "alert"),
    "thr_ops": ("orchestrator", "accent"),
    "thr_plan": ("conductor", "accent"),
}

RGBA = """value => {
  const canvas = document.createElement('canvas').getContext('2d');
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillStyle = value;
  canvas.fillRect(0, 0, 1, 1);
  return [...canvas.getImageData(0, 0, 1, 1).data];
}"""


def settle(page):
    page.wait_for_function("""() => document.getAnimations()
      .every(animation => animation.playState === 'finished')""")


def close_to(actual, expected, tolerance=3):
    return all(abs(a - e) <= tolerance for a, e in zip(actual, expected))


def check_rows(page, theme):
    results = {}
    for thread_id, (role, state) in ROWS.items():
        row = page.locator(f'[data-sidebar-thread-id="{thread_id}"]').first
        row.wait_for()
        info = row.evaluate(f"""(row, toRgba) => {{
          const toColor = {RGBA};
          const scope = row.closest('[data-sidebar-rename-row]') ?? row;
          const mark = scope.querySelector('[role="img"][data-thread-health], [role="img"][data-thread-role], [role="img"] > svg[data-machine-glyph]')
          const img = mark?.closest('[role="img"]') ?? mark;
          if (!img) return null;
          const dot = img.querySelector('[data-role-dot]');
          return {{
            role: img.getAttribute('data-thread-role'),
            state: img.getAttribute('data-role-state'),
            conductor: img.getAttribute('data-conductor'),
            glyph: img.querySelector('svg')?.getAttribute('data-machine-glyph'),
            label: img.getAttribute('aria-label'),
            color: toColor(getComputedStyle(img).color),
            destructive: toColor(getComputedStyle(document.documentElement).getPropertyValue('--destructive')),
            muted: toColor(getComputedStyle(img).getPropertyValue('--muted-foreground')),
            dot: dot ? toColor(getComputedStyle(dot).backgroundColor) : null,
          }};
        }}""")
        assert info is not None, (thread_id, "no mark")
        assert info["role"] == role, (thread_id, info)
        assert info["state"] == state, (thread_id, info)
        assert (info["conductor"] == "true") == (role == "conductor"), (thread_id, info)
        if role is None:
            assert info["dot"] is None, (thread_id, info)
            assert info["muted"] and close_to(info["color"], info["muted"]), (thread_id, info)
        elif state == "accent":
            assert close_to(info["color"], ACCENTS[theme][role]), (thread_id, info)
            assert info["label"].startswith("Оркестратор" if role == "orchestrator" else "Дирижёр"), info
            if thread_id in ("thr_ops", "thr_plan"):
                assert info["glyph"] == role, (thread_id, info)
        else:
            assert close_to(info["color"], info["destructive"]), (thread_id, info)
            assert info["dot"] and close_to(info["dot"], ACCENTS[theme][role]), (thread_id, info)
        results[thread_id] = info
    return results


def check_triggers(page, theme):
    out = {}
    for role in ("none", "orchestrator", "conductor"):
        button = page.locator(f'[data-preview-role="{role}"] button').first
        box = button.bounding_box()
        assert box and abs(box["height"] - 28) <= 1, (role, box)
        assert box["x"] >= 0 and box["x"] + box["width"] <= page.viewport_size["width"], (role, box)
        info = button.evaluate(f"""(button) => {{
          const toColor = {RGBA};
          const css = getComputedStyle(button);
          return {{ role: button.dataset.threadRole, color: toColor(css.color),
            whiteSpace: css.whiteSpace, label: button.getAttribute('aria-label'),
            singleLine: button.scrollHeight <= button.clientHeight + 1 }};
        }}""")
        assert info["role"] == role, info
        assert info["whiteSpace"] == "nowrap" and info["singleLine"], info
        if role == "conductor":
            assert close_to(info["color"], ACCENTS[theme]["conductor"]), info
        if role == "orchestrator":
            expected = [15, 118, 110] if theme == "light" else ACCENTS[theme]["orchestrator"]
            assert close_to(info["color"], expected), info
        out[role] = info
    return out


def inspect(page, url, theme, size, output):
    page.goto(f"{url}/?theme={theme}")
    page.locator('[data-preview-role="conductor"] button:not([disabled])').wait_for()
    settle(page)
    rows = check_rows(page, theme)
    triggers = check_triggers(page, theme)
    page.screenshot(path=output / f"roles-list-{size}-{theme}.png", full_page=True, animations="disabled")

    page.locator('[data-preview-role="orchestrator"] button').click()
    send = page.get_by_role("menuitem", name="Отправить промпт роли")
    send.wait_for()
    radios = page.get_by_role("menuitemradio")
    assert radios.count() == 3, radios.count()
    checked = page.get_by_role("menuitemradio", name="Оркестратор")
    assert checked.get_attribute("aria-checked") == "true"
    for glyph, expected in (("conductor", ACCENTS[theme]["conductor"]),
                            ("orchestrator", [15, 118, 110] if theme == "light" else ACCENTS[theme]["orchestrator"])):
        color = page.locator(f'.session-tree-role-menu [data-role-glyph="{glyph}"]').first.evaluate(
            f"(svg) => ({RGBA})(getComputedStyle(svg).color)")
        assert close_to(color, expected), (glyph, color)
    settle(page)
    menu_box = send.bounding_box()
    assert menu_box and menu_box["x"] >= 0 and menu_box["x"] + menu_box["width"] <= page.viewport_size["width"], menu_box
    page.screenshot(path=output / f"roles-menu-{size}-{theme}.png", animations="disabled")
    send.click()
    page.get_by_text("Промпт роли «Оркестратор» отправлен.").wait_for()
    settle(page)
    page.screenshot(path=output / f"roles-sent-{size}-{theme}.png", animations="disabled")

    # Start clean so the confirmation toast does not cover the next menu.
    page.reload()
    page.locator('[data-preview-role="none"] button:not([disabled])').wait_for()
    page.locator('[data-preview-role="none"] button').click()
    page.get_by_role("menuitem", name="Назначить Дирижёром и отправить промпт").wait_for()
    settle(page)
    page.screenshot(path=output / f"roles-menu-none-{size}-{theme}.png", animations="disabled")
    page.keyboard.press("Escape")
    return {"rows": rows, "triggers": triggers}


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
        results = {}
        for size, viewport in VIEWPORTS.items():
            for theme in ("light", "dark"):
                page = browser.new_page(viewport=viewport, color_scheme=theme, locale="ru-RU")
                results[f"{size}-{theme}"] = inspect(
                    page, f"http://127.0.0.1:{server.server_port}", theme, size, args.output)
                page.close()
        browser.close()
        server.shutdown()
    print(json.dumps(results, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
