"""Check the built panels in both languages in headless Chromium and save screenshots."""
import argparse
import functools
import json
import re
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).parent
SIZES = {"desktop": {"width": 1280, "height": 900}, "phone": {"width": 390, "height": 844}}
# Any browser language except Russian is English.
BROWSERS = {"ru": "ru-RU", "en": "de-DE"}
AUTOPILOT, PRS, CONTROL = r"^(Автопилот|Autopilot)$", r"^PRs?$", r"^(Контроль|Checks)$"
CONFIGURE = r"^(Настроить|Configure)$"
# The panel of language-scenes.tsx and the buttons to press.
PANELS = {
    "autopilot-launched": [AUTOPILOT],
    "autopilot-signals": [AUTOPILOT],
    "autopilot-remote": [AUTOPILOT],
    "autopilot-plan": [AUTOPILOT, r"^(Изменить последовательность|Change the order)"],
    "autopilot-chat": [AUTOPILOT, r"^(Показать итог|Show the summary)$"],
    "prs-reviewed": [PRS, r"^#2 "],
    "issues": [r"^GitHub Issues$"],
    "notes": [r"^TaskNotes$", r"Example own\.md"],
    "control-ok": [CONTROL],
    "connections": [],
    "connections-edit": [CONFIGURE],
    "connections-notes": [r"^Example notes · "],
    "machines": [],
    "work-draft": [r"^(Подготовить тред|Prepare thread)$"],
    "refresh-failed": [],
    "task-link": [],
    "thread-federated": [],
}


def foreign_texts():
    """Words of the autopilot source in the fixture: the page shows them as they came."""
    source = (ROOT / "language-fixture.ts").read_text(encoding="utf8")
    found = re.search(r"export const foreignTexts = \[(.*?)\];", source, re.S)
    texts = re.findall(r"'([^']+)'", found[1])
    return texts + [text.removeprefix("неизвестно: ") for text in texts]


def check(page, language, state, foreign):
    found = page.evaluate("""() => [...document.body.querySelectorAll('*')]
      .filter(e => !e.closest('script,style,textarea,[contenteditable],[data-request]'))
      .flatMap(e => [e.getAttribute('aria-label'), e.title, e.placeholder,
        ...[...e.childNodes].filter(n => n.nodeType === 3).map(n => n.data)]).filter(Boolean)""")
    for text in foreign:
        found = [value.replace(text, "") for value in found]
    russian = [text for text in found if re.search("[а-яё]", text, re.I)]
    assert bool(russian) == (language == "ru"), (state, russian[:5])
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (state, "scrolls sideways")
    cut = page.evaluate("""() => [...document.querySelectorAll('button, select, input, h1, h2, h3, p')]
      .filter(e => e.getClientRects().length).filter(e => !e.closest('table, .overflow-x-auto'))
      .filter(e => { const b = e.getBoundingClientRect(); return b.left < 0 || b.right > innerWidth + 0.5; })
      .map(e => e.textContent || e.getAttribute('aria-label'))""")
    assert not cut, (state, cut)


def show(page, url, panel):
    page.goto(f"{url}&panel={panel}")
    page.locator("#root *").first.wait_for()
    for label in PANELS[panel]:
        page.get_by_role("button", name=re.compile(label)).first.click()
    page.wait_for_function("() => !document.body.innerText.match(/Загружаем|Загрузка…|Loading/)")


def switch(page, url, output, name):
    """The choice on the page works at once, reaches an open tab and survives a reload."""
    other = page.context.new_page()
    show(other, url, "connections")
    show(page, url, "prs-reviewed")
    page.get_by_role("button", name="RU", exact=True).click()
    page.get_by_role("button", name="Автопилот", exact=True).wait_for()
    other.get_by_role("heading", name="Подключения проекта").wait_for()
    page.reload()
    page.get_by_role("button", name="Автопилот", exact=True).wait_for()
    page.screenshot(path=output / f"switched-{name}.png", animations="disabled")
    other.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--chromium")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    foreign = foreign_texts()
    failures = []
    handler = functools.partial(SimpleHTTPRequestHandler, directory=ROOT / "dist")
    handler.log_message = lambda *_: None
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as runtime:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = runtime.chromium.launch(executable_path=args.chromium)

        def context(viewport, theme, locale):
            result = browser.new_context(viewport=viewport, color_scheme=theme, locale=locale, timezone_id="UTC")
            result.clock.set_fixed_time("2026-12-25T12:00:00Z")
            return result

        for size, viewport in SIZES.items():
            for theme in ("light", "dark"):
                url = f"http://127.0.0.1:{server.server_port}/?theme={theme}"
                for language, locale in BROWSERS.items():
                    current = context(viewport, theme, locale)
                    page = current.new_page()
                    for panel in PANELS:
                        show(page, url, panel)
                        page.screenshot(path=args.output / f"{panel}-{language}-{size}-{theme}.png", full_page=True, animations="disabled")
                        try:
                            check(page, language, f"{panel}-{language}-{size}-{theme}", foreign)
                        except AssertionError as error:
                            failures.append(error.args[0])
                    current.close()
            current = context(viewport, "light", "en-US")
            switch(current.new_page(), url.replace("dark", "light"), args.output, size)
            current.close()
            print(size, "done", flush=True)
        browser.close()
        server.shutdown()
    print(json.dumps(failures, ensure_ascii=False, indent=1))
    raise SystemExit(bool(failures))


if __name__ == "__main__":
    main()
