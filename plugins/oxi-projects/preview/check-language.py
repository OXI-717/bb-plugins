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

# A narrow board has one menu with all the filters and an icon for the presets.
ASSIGNEE = r"^(Исполнитель|Assignee|Фильтры, .*|Filters, .*)$"
PRESETS = r"^(Наборы|Presets|Наборы фильтров|Filter presets)$"
BOARD = {
    "list": [], "list-many": [], "list-empty": [], "list-failed": [], "no-projects": [], "all": [],
    "filter-assignee": [ASSIGNEE],
    "presets": [PRESETS],
    "preset-save": [PRESETS, r"^(Сохранить текущий вид как…|Save current view as…)$"],
    "statuses": [r"^(Изменить статус DEMO-1|Change status for DEMO-1)\b"],
    "kanban": [r"^(Канбан|Kanban)$"],
    "item": [], "item-failed": [],
    "create": [r"^(Создать задачу на доске|Create a new Taskboard issue)$"],
    "create-jira": [r"^(Создать задачу на доске|Create a new Taskboard issue)$"],
    "create-options-failed": [r"^(Создать задачу на доске|Create a new Taskboard issue)$"],
    "manage": [], "manage-github-none": [], "manage-jira": [], "manage-no-projects": [],
    "connection-removal": [r"^(Удалить ключ Linear|Remove Linear credential)$"],
    "thread": [], "new-thread": [], "thread-no-project": [],
    "composer": [r"^(Создать задачу из текста|Create Taskboard issue)$"],
    "settings": [], "credentials": [], "credentials-invalid": [],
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
      .filter(e => e.getClientRects().length).filter(e => !e.closest('table, .overflow-x-auto, .tb-kanban-area, .sr-only'))
      .filter(e => { const b = e.getBoundingClientRect(); return b.left < 0 || b.right > innerWidth + 0.5; })
      .map(e => e.textContent || e.getAttribute('aria-label'))""")
    assert not cut, (state, cut)


def show(page, url, panel):
    kind, name = panel.split(":")
    page.goto(f"{url}&{kind}={name}")
    page.locator("#root *").first.wait_for()
    for label in (PANELS if kind == "panel" else BOARD)[name]:
        button = page.get_by_role("button", name=re.compile(label)).or_(page.get_by_role("menuitem", name=re.compile(label)))
        button.first.click()
    if name in ("create", "composer"):
        page.get_by_role("button", name=re.compile(r"^(Приоритет|Priority): ")).wait_for()
    if name == "create-options-failed":
        page.get_by_text(re.compile(r"^(Не удалось загрузить поля|Couldn't load creation options)")).wait_for()
    page.wait_for_function("() => !document.body.innerText.match(/Загружаем|Загрузка…|Loading/)")


def switch_board(page, url, output, name):
    """The switch of the page that has no project settings around it."""
    show(page, url, "board:all")
    russian = page.get_by_role("button", name="Обновить задачи")
    for language, refresh in (("EN", page.get_by_role("button", name="Refresh work items")), ("RU", russian)):
        page.get_by_role("button", name=language, exact=True).click()
        refresh.wait_for()
    page.reload()
    russian.wait_for()
    page.screenshot(path=output / f"switched-board-{name}.png", animations="disabled")


def switch_drafts(page, url, output, name):
    """Real clicks on the switch keep what is typed but not saved in the four forms of the board."""
    def typed(label, value):
        field = page.get_by_label(re.compile(label)).first
        assert field.input_value() == value, (label, field.input_value())

    show(page, url, "board:manage")
    drafts = {
        r"^(Название набора|Preset name for) Example one$": "Мой набор",
        r"^(Порядок статусов|Workflow status order)": "Готово",
        r"^(Ключ API Linear|Linear API key)": "Example draft",
        r"^(Ключ команды Linear|Linear team key)": "НОВЫЙ",
    }
    for label, value in drafts.items():
        page.get_by_label(re.compile(label)).first.fill(value)
    for language, heading in (("RU", "Подключения проекта"), ("EN", "Project connections")):
        page.get_by_role("button", name=language, exact=True).click()
        page.get_by_role("heading", name=heading).wait_for()
        page.wait_for_timeout(500)
        for label, value in drafts.items():
            typed(label, value)
    page.screenshot(path=output / f"drafts-settings-{name}.png", full_page=True, animations="disabled")
    # The dialog of a new task covers the switch, so another tab changes the language.
    other = page.context.new_page()
    show(other, url, "board:all")
    show(page, url, "board:create")
    drafts = {r"^(Заголовок|Title)$": "Моя задача", r"^(Описание|Description)$": "Мой текст"}
    for label, value in drafts.items():
        page.get_by_label(re.compile(label)).fill(value)
    page.get_by_role("button", name=re.compile(r"^(Приоритет|Priority): ")).click()
    page.get_by_text("High", exact=True).last.click()
    for language, button in (("RU", "Приоритет: High"), ("EN", "Priority: High")):
        other.get_by_role("button", name=language, exact=True).click()
        page.get_by_role("button", name=button).wait_for()
        page.wait_for_timeout(500)
        page.get_by_role("button", name=button).wait_for()
        for label, value in drafts.items():
            typed(label, value)
    page.screenshot(path=output / f"drafts-create-{name}.png", animations="disabled")
    other.close()


def switch(page, url, output, name):
    """The choice on the page works at once, reaches an open tab and survives a reload."""
    other = page.context.new_page()
    show(other, url, "panel:connections")
    show(page, url, "panel:prs-reviewed")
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
    parser.add_argument("--only", choices=("panel", "board", "switch"), help="only the panels, the task board or the language switch")
    parser.add_argument("--size", choices=tuple(SIZES), help="only one of the two window sizes")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    foreign = foreign_texts()
    panels = [f"{kind}:{name}" for kind, names in (("panel", PANELS), ("board", BOARD)) if args.only in (None, kind) for name in names]
    failures = []
    handler = functools.partial(SimpleHTTPRequestHandler, directory=ROOT / "dist")
    handler.log_message = lambda *_: None
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, sync_playwright() as runtime:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = runtime.chromium.launch(executable_path=args.chromium)

        def context(viewport, theme, locale):
            result = browser.new_context(viewport=viewport, color_scheme=theme, locale=locale, timezone_id="UTC")
            result.set_default_timeout(10_000)
            result.clock.set_fixed_time("2026-12-25T12:00:00Z")
            return result

        for size, viewport in SIZES.items():
            if args.size not in (None, size):
                continue
            for theme in ("light", "dark"):
                url = f"http://127.0.0.1:{server.server_port}/?theme={theme}"
                for language, locale in BROWSERS.items():
                    current = context(viewport, theme, locale)
                    page = current.new_page()
                    for panel in panels:
                        show(page, url, panel)
                        file = panel.removeprefix("panel:").replace(":", "-")
                        page.screenshot(path=args.output / f"{file}-{language}-{size}-{theme}.png", full_page=True, animations="disabled")
                        try:
                            check(page, language, f"{panel}-{language}-{size}-{theme}", foreign)
                        except AssertionError as error:
                            failures.append(error.args[0])
                    current.close()
            current = context(viewport, "light", "en-US")
            switch(current.new_page(), url.replace("dark", "light"), args.output, size)
            switch_board(current.new_page(), url.replace("dark", "light"), args.output, size)
            switch_drafts(current.new_page(), url.replace("dark", "light"), args.output, size)
            current.close()
            print(size, "done", flush=True)
        browser.close()
        server.shutdown()
    print(json.dumps(failures, ensure_ascii=False, indent=1))
    raise SystemExit(bool(failures))


if __name__ == "__main__":
    main()
