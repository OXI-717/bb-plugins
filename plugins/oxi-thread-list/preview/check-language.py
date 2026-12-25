"""Check the built list in both languages in headless Chromium and save screenshots."""
import argparse
import functools
import re
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

SIZES = {"desktop": {"width": 1280, "height": 900}, "phone": {"width": 390, "height": 844}}
TEXTS = {
    "ru": {"browser": "ru-RU", "language": "Язык", "role": "Роль треда", "restart": "Перезапустить сессию",
           "question": "Перезапустить сессию?", "cancel": "Отмена", "group": "Свернуть машину Mac"},
    # Any other browser language is English too.
    "en": {"browser": "de-DE", "language": "Language", "role": "Thread role", "restart": "Restart session",
           "question": "Restart the session?", "cancel": "Cancel", "group": "Collapse machine Mac"},
}
# The synthetic thread, project and machine names are Russian on purpose: names stay as entered.
NAMES = re.compile("Подготовить выпуск|Проверить на сервере|Собрать приложение|Разобрать очередь задач|"
                   "Свести итоги недели|Проверить мобильную версию|Обновить документацию|Обновить сайт|"
                   "Спланировать релиз|Координировать проверки|Приложение|Сайт|Сервер|Действия треда")


def check(page, language, state):
    page.wait_for_function("() => document.getAnimations().every(a => a.playState === 'finished')")
    found = page.evaluate("""() => [...document.body.querySelectorAll('*')]
      .filter(e => !e.closest('script,style') && e.getClientRects().length)
      .flatMap(e => [e.getAttribute('aria-label'), e.title,
        ...[...e.childNodes].filter(n => n.nodeType === 3).map(n => n.data)]).filter(Boolean)""")
    russian = [text for text in found if re.search("[а-яё]", NAMES.sub("", text), re.I)]
    assert bool(russian) == (language == "ru"), (state, russian[:5])
    cut = page.evaluate("""() => [...document.querySelectorAll('[role=menu],[role=dialog],[data-vaul-drawer]')]
      .map(e => e.getBoundingClientRect()).filter(b => b.left < 0 || b.right > innerWidth).length""")
    assert not cut, state


def inspect(page, url, language, name, output):
    text = TEXTS[language]
    shot = lambda state: (check(page, language, state),
                          page.screenshot(path=output / f"{state}-{name}.png", animations="disabled"))
    page.goto(url)
    page.get_by_role("button", name=text["group"]).first.wait_for()
    page.wait_for_function("() => document.querySelectorAll('[data-machine-glyph]').length > 5")
    shot("list")
    page.locator('[data-preview-role="conductor"] button').click()
    page.get_by_role("menuitemradio").first.wait_for()
    shot("role")
    page.keyboard.press("Escape")
    page.get_by_role("button", name="Действия треда").click()
    page.get_by_role("menuitem", name=text["restart"]).wait_for()
    shot("actions")
    page.get_by_role("menuitem", name=text["restart"]).click()
    page.get_by_role("dialog").get_by_text(text["question"], exact=True).wait_for()
    shot("restart")
    page.get_by_role("dialog").get_by_role("button", name=text["cancel"]).click()


def switch(page, url, output, name):
    """The choice in the list menu works at once, reaches an open tab and survives a reload."""
    other = page.context.new_page()
    other.goto(url)
    other.get_by_role("button", name=TEXTS["en"]["group"]).first.wait_for()
    page.goto(url)
    page.get_by_role("button", name=TEXTS["en"]["group"]).first.wait_for()
    page.locator('button[aria-label$=" actions"]').first.click()
    page.get_by_role("menuitem", name="Language").click()
    page.get_by_role("menuitemradio", name="RU").wait_for()
    page.wait_for_function("() => document.getAnimations().every(a => a.playState === 'finished')")
    page.screenshot(path=output / f"language-{name}.png", animations="disabled")
    page.get_by_role("menuitemradio", name="RU").click()
    for tab in (page, other):
        tab.locator(f'button[aria-label="{TEXTS["ru"]["group"]}"]').first.wait_for(state="attached")
    page.reload()
    page.get_by_role("button", name=TEXTS["ru"]["group"]).first.wait_for()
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
        url = f"http://127.0.0.1:{server.server_port}/"
        browser = runtime.chromium.launch(executable_path=args.chromium)
        for size, viewport in SIZES.items():
            for language in TEXTS:
                for theme in ("light", "dark"):
                    context = browser.new_context(viewport=viewport, color_scheme=theme, locale=TEXTS[language]["browser"])
                    inspect(context.new_page(), url, language, f"{language}-{size}-{theme}", args.output)
                    context.close()
            context = browser.new_context(viewport=viewport, color_scheme="light", locale="en-US")
            switch(context.new_page(), url, args.output, size)
            context.close()
            print(size, "ok")
        browser.close()
        server.shutdown()


if __name__ == "__main__":
    main()
