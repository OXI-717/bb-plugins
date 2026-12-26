// The preview exposes its actual locale dictionary. Expectations use semantic
// keys, not translations copied into the browser driver.
export async function checks(page, scenario, check) {
  const t = await page.evaluate(() => window.previewCopy);
  check(await page.locator('html').getAttribute('data-theme') ===
    (await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light'),
    'preview theme mismatch');
  const main = page.getByRole('main');
  const button = name => main.getByRole('button', {name, exact: true});
  const visible = locator => locator.waitFor({state: 'visible'});
  await visible(main.getByRole('heading', {name: t.title, exact: true}));
  // Every state, including errors, has the same single project link in the description.
  const star = main.getByRole('link');
  check(await star.count() === 1, 'expected one project link');
  check(await star.innerText() === t.starOnGitHub, 'project link text');
  check(await star.getAttribute('href') === 'https://github.com/OXI-717/bb-plugins', 'project link address');
  check(await star.evaluate(node => node.parentElement.previousElementSibling.matches('header')), 'project link is not in the description');
  check(await star.evaluate(node => node.getClientRects().length === 1), 'project link is split');
  const machines = main.locator('.vg-current-machines');
  if (scenario.expect === 'loading') {
    await visible(main.getByText(t.loading, {exact: true}));
    check(await button(t.block).isDisabled(), 'block must be disabled');
    check(await main.getByRole('alert').count() === 0, 'error while loading');
    await star.scrollIntoViewIfNeeded();
    return;
  }
  if (scenario.expect === 'unavailable') {
    await visible(main.getByRole('alert'));
    await visible(main.getByText(t.statusUnavailable, {exact: true}));
    check(await button(t.block).isDisabled(), 'block must be disabled');
    check(await button(t.refresh).isEnabled(), 'refresh must be enabled');
    // Include controls behind collapsed details; language is a local preference.
    const mutations = main.locator('button:not(.vg-language),input[type=checkbox]')
      .filter({hasNotText: t.refresh});
    check(await mutations.count() >= 5, 'missing mutation controls');
    check(await mutations.evaluateAll(nodes => nodes.every(node => node.matches(':disabled'))),
      'enabled mutation on error');
    return;
  }
  await visible(machines.getByRole('listitem').first());
  check(await button(t.refresh).isEnabled(), 'refresh must be enabled');
  if (scenario.params?.long) {
    check((await machines.locator('li span').first().innerText()).length > 50, 'missing long name');
  }
  switch (scenario.expect) {
    case 'connected':
      await visible(machines.getByText(t.connected, {exact: true}));
      await visible(button(t.block));
      check(await button(t.block).isEnabled(), 'manual block must be enabled');
      break;
    case 'unknown':
      await visible(machines.getByText(t.unknown, {exact: true}));
      await visible(button(t.restorePlugins));
      check(await button(t.restorePlugins).isDisabled(), 'unsafe recovery');
      await button(t.restorePlugins).scrollIntoViewIfNeeded();
      break;
    case 'history':
      await main.locator('summary').filter({hasText: t.stopped}).click();
      await visible(main.getByText(t.threadUnavailable, {exact: true}));
      await visible(button(t.resumeThread).nth(1));
      check(await main.locator('.vg-stop-history > li').count() === 3, 'missing stops');
      await main.locator('.vg-stop-history').scrollIntoViewIfNeeded();
      break;
    case 'events': {
      const summary = main.locator('summary').filter({hasText: t.events});
      const events = summary.locator('..').locator('.vg-events');
      await summary.click();
      await visible(events.locator('time').nth(2));
      check(await events.locator('p').count() === 3, 'missing events');
      await events.scrollIntoViewIfNeeded();
      break;
    }
    case 'changes': {
      // Open without a click: a release must be seen.
      const changes = main.locator('summary').filter({hasText: t.changes}).locator('..').locator('.vg-events');
      await visible(changes.locator('time').nth(4));
      check(await changes.locator('p.vg-help').filter({hasText: t.changedBy}).count() === 5, 'missing authors');
      await changes.scrollIntoViewIfNeeded();
      break;
    }
    case 'hostBlocked':
      await visible(machines.getByText(t.hostBlocked, {exact: true}));
      await visible(machines.getByText(t.hostNotBlocked, {exact: true}));
      check(await machines.locator('button[aria-pressed=true]').count() === 1, 'host block scope');
      break;
    case 'controllerProblem': {
      const problem = main.locator('.vg-error[role=status]');
      await visible(problem.locator('p'));
      check(await main.locator('dd').filter({hasText: t.partial}).count() === 1, 'failure missing in overview');
      check(await main.getByText(t.coordinating, {exact: true}).count() === 0, 'failure hidden by progress');
      check(await main.getByText(t.retryAfter).count() === 0, 'stale retry time');
      await problem.scrollIntoViewIfNeeded();
      break;
    }
    default: throw new Error('Missing scenario expectations');
  }
}
