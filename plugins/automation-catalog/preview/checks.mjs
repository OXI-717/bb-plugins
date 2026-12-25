const SETTINGS = "/settings/plugins/automation-catalog";
const REPOSITORY = "https://github.com/OXI-717/bb-plugins";
const visible = locator => locator.waitFor({ state: "visible" });

// One quiet repository link in the explanation below the header actions, on one line.
async function repositoryLink(page, main, check) {
  const link = main.getByRole("link", { name: "Звезда на GitHub", exact: true });
  check(await link.count() === 1, "expected one repository link");
  if (await link.count() !== 1) return;
  check(await link.evaluate((el, href) => el.getAttribute("href") === href && el.target === "_blank" &&
    el.rel === "noopener noreferrer", REPOSITORY), "wrong repository link");
  check(await link.evaluate(el => el.getClientRects().length === 1 && getComputedStyle(el).fontSize === "12px"),
    "repository link is split or restyled");
  await link.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  check(await link.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none" &&
    parseFloat(getComputedStyle(el).outlineOffset) > 0), "repository link has no visible focus");
  await link.blur();
  const create = main.getByRole("button", { name: "Создать автоматизацию", exact: true });
  check(await create.isVisible() && await create.isEnabled(), "actions are not available");
  check(await link.evaluate(el => [...document.querySelectorAll("main header button")]
    .every(button => button.getBoundingClientRect().bottom <= el.getBoundingClientRect().top)),
    "repository link is not below the header actions");
}

export async function checks(page, { name, expect }, check) {
  const main = page.getByRole("main");
  await repositoryLink(page, main, check);
  if (["loading", "error", "empty"].includes(name)) {
    await visible(main.getByText(expect));
    await repositoryLink(page, main, check);
    return;
  }
  const link = main.getByRole("link", { name: "Открыть настройки плагина", exact: true });
  const triage = main.getByRole("button", { name: "Разобрать проблемы (1)", exact: true });
  await visible(triage);
  await page.locator("html[data-parent-checked]").waitFor({ state: "attached" });
  check(await page.evaluate(() => document.documentElement.classList.contains(
    matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")), "theme mismatch");
  check(await triage.evaluate(el => getComputedStyle(el).borderTopWidth === "1px"), "missing plugin styles");

  if (name === "live") {
    check(await link.count() === 0, "settings link for a live parent");
    check(await main.getByRole("alert").count() + await main.getByRole("note").count() === 0, "warning for a live parent");
    return;
  }
  if (name === "discussion-error") {
    await triage.click();
    await visible(main.getByRole("alert").filter({ hasText: expect }));
    await visible(link);
    check(await link.getAttribute("href") === SETTINGS, "wrong settings address");
    return;
  }
  const blocked = name !== "unavailable";
  const notice = main.getByRole(blocked ? "alert" : "note").filter({ hasText: expect });
  await visible(notice);
  check(await notice.evaluate((el, warning) => {
    const style = getComputedStyle(el);
    const transparent = ["rgba(0, 0, 0, 0)", "transparent"].includes(style.backgroundColor);
    return style.borderTopStyle === "solid" && (!warning || !transparent);
  }, blocked), "unstyled notice");
  check(await link.getAttribute("href") === SETTINGS, "wrong settings address");
  // A host with in-app navigation takes the click over; the page must not reload.
  await link.click();
  await page.mouse.move(0, 0);
  check(await page.evaluate(() => document.documentElement.dataset.openedSettings === "true"), "settings not opened");
}
