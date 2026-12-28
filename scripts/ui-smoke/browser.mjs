// Executed inside the page. Scroll nested panes as well as the window so
// controls below the fold are checked where a pointer could actually hit them.
function geometry(root) {
  const issues = new Set();
  const width = document.documentElement.clientWidth;
  const elements = [document.documentElement, document.body, ...document.body.querySelectorAll('*')];
  const scroll = elements.filter(el => el.scrollHeight > el.clientHeight)
    .map(el => [el, el.scrollTop]);
  let targets = 0;
  for (const el of elements) {
    // Closed details can retain layout boxes even though only the summary paints.
    if (el.closest('details:not([open]) > :not(summary)')) continue;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (!rect.width || !rect.height || style.visibility !== 'visible') continue;
    if (rect.right > width + 1 || (el.clientWidth && el.scrollWidth - el.clientWidth > 1)) {
      issues.add('overflow: ' + el.localName);
    }
    if (!el.matches('button, a[href], [role=button], [role=link]') ||
        el.matches(':disabled') || el.closest('[aria-disabled=true]')) continue;
    el.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
    const {left, top, width: w, height: h} = el.getBoundingClientRect();
    const hit = document.elementFromPoint(left + w / 2, top + h / 2);
    targets++;
    if (!hit || !el.contains(hit)) issues.add('hit-test: ' + el.localName + '#' +
      elements.indexOf(el) + ' at ' + [left, top, w, h].map(Math.round).join(',') +
      ' covered by ' + (hit?.localName ?? 'nothing'));
  }
  for (const [el, top] of scroll) el.scrollTop = top;
  return {issues: [...issues], targets, nonempty: Boolean(root.innerText.trim())};
}

export async function attempt(browser, origin, spec, scenario, screen, theme, checks, screenshot) {
  const errors = new Set();
  let assertions = 0;
  const check = (ok, reason) => {
    assertions++;
    if (!ok) errors.add(reason);
  };
  const {width, height, touch} = screen;
  const context = await browser.newContext({
    viewport: {width, height}, hasTouch: touch, locale: spec.lang, timezoneId: 'UTC',
    colorScheme: theme, reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const faults = new Set();
  let blocked = false;
  try {
    context.setDefaultTimeout(3000);
    context.on('console', msg => { if (msg.type() === 'error') faults.add('console.error'); });
    context.on('weberror', () => faults.add('pageerror'));
    context.on('requestfailed', () => faults.add('requestfailed'));
    context.on('response', r => { if (r.status() >= 400) errors.add('HTTP ' + r.status()); });
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      errors.add('external request');
      return route.abort();
    });
    await context.routeWebSocket('**/*', socket => {
      errors.add('websocket');
      return socket.close();
    });
    const page = await context.newPage();
    const renderFailure = new Promise(resolve => page.on('pageerror', () => {
      faults.add('pageerror');
      resolve();
    }));
    await page.clock.setFixedTime(new Date('2026-01-01T12:00:00Z'));
    const query = new URLSearchParams({...scenario.params, scenario: scenario.name, lang: spec.lang, theme});
    try {
      await page.goto(origin + '/?' + query);
      await page.addStyleTag({content: '*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}'});
      const root = page.locator(spec.root);
      await Promise.race([renderFailure, root.locator(spec.landmark).waitFor({state: 'visible'})]);
      if (faults.has('pageerror')) throw new Error('render failed');
      if (!scenario.failure) {
        await checks(page, scenario, check);
        check(assertions > 0, 'zero scenario assertions');
      }
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const layout = await root.evaluate(geometry);
      check(layout.nonempty, 'empty root');
      check(layout.issues.length === 0, layout.issues.join(', '));
      assertions += layout.targets;
    } catch (e) {
      if (!faults.has('pageerror'))
        errors.add(e.name === 'TimeoutError' ? 'missing landmark or expected state: ' + (/waiting for .+/.exec(e.message)?.[0] ?? 'unnamed') : 'scenario exception');
    }
    await page.screenshot({path: screenshot, animations: 'disabled'});
  } catch {
    blocked = true;
    errors.add('browser or screenshot unavailable');
  } finally {
    await context.close();
  }
  // Error checks still execute on a render failure before the first landmark.
  for (const kind of ['console.error', 'pageerror', 'requestfailed']) check(!faults.has(kind), kind);
  return {status: blocked ? 'BLOCKED' : errors.size ? 'FAIL' : 'PASS', assertions, errors: [...errors]};
}
