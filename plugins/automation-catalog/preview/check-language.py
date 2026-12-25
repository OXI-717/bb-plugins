"""Check the built catalog in both languages in headless Chromium and save screenshots."""
import argparse
import functools
import re
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

SIZES = {"desktop": {"width": 1280, "height": 900}, "phone": {"width": 390, "height": 844}}
TEXTS = {
    "ru": {"browser": "ru-RU", "title": "Автоматизации", "create": "Создать автоматизацию", "technical": "Технические сведения",
           "remove": "Удалить из BB", "cancel": "Отмена", "review": "Разобрать с агентом", "audits": "Журнал аудитов", "add": "Добавить запись"},
    # Any other browser language is English too.
    "en": {"browser": "de-DE", "title": "Automations", "create": "Create automation", "technical": "Technical details",
           "remove": "Delete from BB", "cancel": "Cancel", "review": "Review with an agent", "audits": "Audit journal", "add": "Add a record"},
}
# A failed run, a BB agent, a registry warning and a one-off execution of the synthetic catalog.
CARDS = {"failed": "ext_3", "agent": "ext_36", "warning": "ext_64", "one-off": "ext_26"}


def check(page, language, state):
    found = page.evaluate("""() => [...document.body.querySelectorAll('*')]
      .filter(e => !e.closest('script,style'))
      .flatMap(e => [e.getAttribute('aria-label'), e.title, e.placeholder,
        ...[...e.childNodes].filter(n => n.nodeType === 3).map(n => n.data)]).filter(Boolean)""")
    russian = [text for text in found if re.search("[а-яё]", text, re.I)]
    assert bool(russian) == (language == "ru"), (state, russian[:5])
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), state
    cut = page.evaluate("""() => [...document.querySelectorAll('main button, main select, main h1')]
      .filter(e => e.getClientRects().length).filter(e => !e.closest('table, .overflow-x-auto'))
      .filter(e => { const b = e.getBoundingClientRect(); return b.left < 0 || b.right > innerWidth + 0.5; })
      .map(e => e.textContent)""")
    assert not cut, (state, cut)


def inspect(page, url, language, name, output):
    text = TEXTS[language]

    def shot(state):
        check(page, language, state)
        page.screenshot(path=output / f"{state}-{name}.png", animations="disabled")

    def button(label):
        return page.get_by_role("button", name=label, exact=True)

    page.goto(url)
    page.get_by_role("heading", name=text["title"]).wait_for()
    page.locator("table").wait_for()
    shot("list")
    button(text["create"]).click()
    shot("create")
    for state, key in CARDS.items():
        page.goto(f"{url}&path={key}")
        page.get_by_text(text["technical"], exact=True).wait_for()
        page.locator("article").first.wait_for()
        shot(f"card-{state}")
    page.goto(f"{url}&path={CARDS['agent']}")
    button(text["remove"]).click()
    button(text["cancel"]).scroll_into_view_if_needed()
    shot("delete")
    button(text["cancel"]).click()
    button(text["review"]).click()
    page.locator("textarea").wait_for()
    # The request to an agent is Russian in both languages by design.
    page.locator("textarea").evaluate("e => { e.value = ''; e.textContent = ''; e.removeAttribute('aria-label'); }")
    shot("draft")
    page.goto(f"{url}&path=audits/ext_1")
    button(text["add"]).click()
    shot("audits")


def switch(page, url, output, name):
    """The choice on the page works at once, reaches an open tab and survives a reload."""
    other = page.context.new_page()
    other.goto(url)
    other.get_by_role("heading", name=TEXTS["en"]["title"]).wait_for()
    page.goto(url)
    page.get_by_role("button", name="RU", exact=True).click()
    for tab in (page, other):
        tab.get_by_role("heading", name=TEXTS["ru"]["title"]).wait_for()
    page.reload()
    page.get_by_role("heading", name=TEXTS["ru"]["title"]).wait_for()
    page.screenshot(path=output / f"switched-{name}.png", animations="disabled")
    other.close()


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

        def context(viewport, theme, locale):
            result = browser.new_context(viewport=viewport, color_scheme=theme, locale=locale, timezone_id="UTC")
            result.clock.set_fixed_time("2026-12-25T12:00:00Z")
            return result

        for size, viewport in SIZES.items():
            for theme in ("light", "dark"):
                url = f"http://127.0.0.1:{server.server_port}/?scenario=states&theme={theme}"
                for language in TEXTS:
                    current = context(viewport, theme, TEXTS[language]["browser"])
                    inspect(current.new_page(), url, language, f"{language}-{size}-{theme}", args.output)
                    current.close()
            current = context(viewport, "light", "en-US")
            switch(current.new_page(), url.replace("dark", "light"), args.output, size)
            current.close()
            print(size, "ok")
        browser.close()
        server.shutdown()


if __name__ == "__main__":
    main()
