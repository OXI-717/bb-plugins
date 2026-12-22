const SETTINGS = "/settings/plugins/automation-catalog";
const visible = locator => locator.waitFor({ state: "visible" });

export async function checks(page, { name, expect }, check) {
  const main = page.getByRole("main");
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
