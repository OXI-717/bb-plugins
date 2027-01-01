const visible = locator => locator.waitFor({state: 'visible'});
const remaining = row => row.getByText('Осталось 79%', {exact: true});

/** The dialog of the thread header, where the owner moves a begun chat. */
async function threadChecks(page, {name, expect}, check) {
  const trigger = page.getByRole('button', {name: /Подписка треда/});
  await trigger.click();
  const move = page.getByRole('region', {name: 'Выбор аккаунта'});
  await visible(move);
  // It stays in the page under the open dialog.
  await page.locator('.pool-overview-root button').evaluateAll(all => all.forEach(element => { element.style.visibility = 'hidden'; }));
  const second = move.getByRole('button', {name: /^second@example\.com/});
  const confirm = move.getByRole('group', {name: 'Подтверждение переноса'});
  const inSight = async button => check(await button.evaluate(element => {
    const {top, bottom, left, width} = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, (top + bottom) / 2));
  }), 'the button of the move is out of sight');
  // The account of this chat is off: the window begins with that and offers the move at once.
  if (name === 'thread-back') {
    await visible(move.getByText('Аккаунт выключен. Чтобы чат продолжил, перенесите его.', {exact: true}));
    // The open window hides the header from a search by role.
    check(await page.locator('button[aria-label="Подписка треда: first@example.com · аккаунт выключен, чат ждёт"]').count() === 1, 'the header calls a closed account ready');
    await visible(confirm.getByText(expect));
    await visible(confirm.getByRole('checkbox', {name: 'Повторить сорвавшийся ход', exact: true}));
    const go = confirm.getByRole('button', {name: 'Перенести на second@example.com', exact: true});
    await inSight(go);
    await go.click();
    await visible(move.getByText('Чат перенесён. Следующее сообщение пойдёт на новый аккаунт. Сорвавшийся ход повторится сам.', {exact: true}));
    await page.locator('button[aria-label="Подписка треда: second@example.com · готов"]').waitFor({state: 'attached'});
    await move.getByRole('button', {name: /^first@example\.com/}).click();
    await visible(confirm.getByText('Чат вернётся на аккаунт, где хранится память агента. Ничего не потеряется.'));
    check(!(await confirm.innerText()).includes('помнить не будет'), 'going back threatens a loss');
    return;
  }
  if (name === 'thread-old-launcher') {
    check(await second.isDisabled() && await move.getByRole('button', {name: /^third-/}).isDisabled(), 'a move is offered to an old launcher');
    await visible(move.getByText(expect));
    return;
  }
  await second.click();
  await visible(confirm.getByText(expect));
  await visible(confirm.getByText('Ещё не перенесено.', {exact: true}));
  await inSight(confirm.getByRole('button', {name: 'Перенести чат', exact: true}));
}

// The first line of the page: seen without scrolling, reachable by keyboard, large enough for a finger.
// A pool without accounts does not show the repository link.
const withoutAccounts = ['routing', 'empty', 'subscribed', 'subscription-error'];
async function firstLine(page, name, check) {
  const bare = withoutAccounts.includes(name);
  const star = page.getByRole('link', {name: 'Звезда на GitHub', exact: true});
  const jump = page.getByRole('button', {name: 'Маршрутизация', exact: true});
  if (!bare) await visible(star);
  check(await star.count() === (bare ? 0 : 1), 'wrong number of repository links');
  const english = page.getByRole('button', {name: 'EN', exact: true});
  check(await english.getAttribute('aria-pressed') === 'false' &&
    await page.getByRole('button', {name: 'RU', exact: true}).getAttribute('aria-pressed') === 'true', 'the browser language is not taken');
  check(await english.evaluate(element => element.getBoundingClientRect().bottom <= innerHeight &&
    (innerWidth >= 640 || element.getBoundingClientRect().height >= 44)), 'the language switch is out of the first screen or too small');
  if (!bare) check(await star.evaluate(link => {
    const text = link.querySelector('span'), muted = document.createElement('i');
    muted.style.color = 'var(--muted-foreground)';
    link.after(muted);
    const style = getComputedStyle(link), quiet = style.color === getComputedStyle(muted).color;
    muted.remove();
    return quiet && style.fontSize === '12px' && style.borderTopWidth === '0px' && link.getClientRects().length === 1 &&
      getComputedStyle(text).textDecorationLine === 'underline' && link.querySelectorAll('svg').length === 2;
  }), 'the repository link is not one quiet line with two icons');
  for (const item of bare ? [jump] : [star, jump]) {
    check(await item.evaluate(element => {
      const box = element.getBoundingClientRect();
      return scrollY === 0 && box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth &&
        element.parentElement === document.querySelector('.pool-overview-root').firstElementChild &&
        box.height >= (innerWidth < 640 ? 44 : 32);
    }), 'the first line is out of the first screen or too small');
  }
}

/** Every string of the page, also those that only a screen reader says. */
const strings = page => page.evaluate(() => [...document.body.querySelectorAll('*')].flatMap(element =>
  ['STYLE', 'SCRIPT'].includes(element.tagName) ? [] : [...['aria-label', 'title', 'placeholder'].map(name => element.getAttribute(name)),
    ...[...element.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent)]).filter(Boolean));
const russian = async page => (await strings(page)).filter(text => /[А-Яа-яЁё]/.test(text));
const fits = page => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

/** One click changes the whole page, with every card and dialog. */
async function englishChecks(page, expect, check) {
  const say = async place => {
    check((await russian(page)).length === 0, `Russian text in English: ${place}`);
    check(await fits(page), `the page scrolls sideways in English: ${place}`);
  };
  await page.getByRole('button', {name: 'EN', exact: true}).click();
  await visible(page.getByRole('region', {name: 'Pool overview'}));
  await say('the page');
  for (const block of ['Advanced', 'Shared weekly rules', 'Machine tokens', 'Change journal']) {
    const title = page.getByRole('button', {name: block, exact: true});
    check(await title.evaluate(element => getComputedStyle(element).borderTopWidth === '0px'), `a frame inside the frame: ${block}`);
    await title.click();
  }
  await visible(page.getByText(/claude@example\.com: primary → reserve$/));
  await say('the closed blocks');
  for (const [id, email] of [['claude', 'claude'], ['codex', 'codex'], ['cursor', 'cursor'], ['devin', 'devin'], ['agy', 'native']]) {
    const section = page.locator(`#pool-provider-${id}`);
    await section.getByRole('button', {name: `Open ${email}@example.com`, exact: true}).click();
    const card = section.getByRole('region', {name: `${email}@example.com`});
    await visible(card);
    const blocks = card.locator(':scope > details > summary');
    for (const summary of await blocks.all()) await summary.click();
    const names = (await blocks.allInnerTexts()).join();
    check(expect.split(',').every(block => names.includes(block)), `missing blocks for ${id}`);
    await say(`the card of ${id}`);
  }
  await page.locator('#pool-provider-claude').getByRole('button', {name: 'Actions: claude@example.com', exact: true}).click();
  await say('the menu of an account');
  await page.getByRole('menuitem', {name: 'Set role…', exact: true}).click();
  await visible(page.getByRole('dialog'));
  await say('a dialog');
  await page.getByRole('dialog').getByRole('button', {name: 'Cancel', exact: true}).click();
  await page.getByRole('button', {name: 'RU', exact: true}).click();
  await visible(page.getByRole('region', {name: 'Обзор пула'}));
  check(await fits(page), 'the page scrolls sideways in Russian');
  await page.getByRole('button', {name: 'EN', exact: true}).click();
  // The choice survives a reload, which also puts away the closed menu that a phone keeps below the screen.
  await page.reload();
  await visible(page.getByRole('region', {name: 'Pool overview'}));
  const claude = page.locator('#pool-provider-claude');
  await claude.getByRole('button', {name: 'Open claude@example.com', exact: true}).click();
  await visible(claude.getByRole('region', {name: 'claude@example.com'}));
  await say('the page after a reload');
  await page.evaluate(() => scrollTo(0, 0));
}

export async function checks(page, {name, expect}, check) {
  if (name.startsWith('thread-')) return threadChecks(page, {name, expect}, check);
  const overview = page.getByRole('region', {name: 'Обзор пула'});
  const claude = page.locator('#pool-provider-claude');
  await visible(overview);
  // Wait for the first status response, not the initial empty component.
  const subscription = page.getByRole('region', {name: 'Подписка на внешний пул'});
  await visible(name === 'subscription-error' ? subscription : page.getByText('Монитор выключен', {exact: true}));
  check(await page.evaluate(() => document.documentElement.lang === 'ru' &&
    document.documentElement.classList.contains(matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark' : 'light')), 'language or theme mismatch');
  check(await claude.getByRole('switch').evaluate(el => {
    const style = getComputedStyle(el);
    return style.display === 'flex' && style.borderTopWidth === '1px' &&
      style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
  }), 'missing plugin styles');
  await firstLine(page, name, check);

  if (name === 'routing') {
    const toggle = page.getByRole('switch', {name: expect, exact: true});
    await visible(toggle);
    // From the first line by keyboard: the block comes into view and takes the focus.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    check(await toggle.evaluate(el => {
      const box = el.getBoundingClientRect(), block = document.activeElement;
      return scrollY > 0 && box.top >= 0 && box.bottom <= innerHeight && block.contains(el) &&
        block.getAttribute('aria-label') === 'Маршрутизация' && getComputedStyle(block).boxShadow !== 'none';
    }), 'the link does not lead to the routing block');
    check(await toggle.getAttribute('aria-checked') === 'false', 'cross-exit failover enabled by default');
    await toggle.click();
    await visible(page.getByRole('switch', {name: expect, checked: true}));
    await toggle.evaluate(el => el.scrollIntoView({block: 'center'}));
    return;
  }
  if (name === 'empty') {
    await visible(page.getByRole('heading', {name: expect}));
    const add = page.getByRole('button', {name: 'Войти в Claude', exact: true});
    await visible(add);
    check(await add.isEnabled(), 'cannot add an account');
    check(await subscription.getByLabel('Адрес внешнего пула').isVisible() &&
      await subscription.getByLabel('Клиентский токен').getAttribute('type') === 'password', 'cannot connect an external pool');
    return;
  }
  const codex = page.locator('#pool-provider-codex');
  if (name === 'subscribed') {
    await subscription.getByLabel('Адрес внешнего пула').fill('https://pool.example');
    await subscription.getByLabel('Клиентский токен').fill('synthetic-client-token');
    await subscription.getByRole('button', {name: 'Подключить', exact: true}).click();
    await visible(subscription.getByText(expect, {exact: true}));
    check((await subscription.innerText()).includes('Codex: 3 модели'), 'missing provider summary');
    const text = await codex.innerText();
    check(text.includes('pool.example') && text.includes('gpt-example-codex') &&
      text.includes('Локальный вход Codex на этом BB не используется'), 'missing external pool in the Codex card');
    check(await codex.getByRole('switch').count() === 0 && !text.includes('Добавить аккаунт'), 'local Codex controls still offered');
    check((await overview.innerText()).includes('всё в норме'), 'overview ignores the external pool');
    check(!(await page.locator('#root').innerHTML()).includes('synthetic-client-token'), 'credential left on the page');
    await subscription.getByRole('button', {name: 'Отключить', exact: true}).click();
    await visible(subscription.getByRole('group', {name: 'Подтверждение отключения'}));
    await subscription.getByRole('button', {name: 'Отмена', exact: true}).click();
    await subscription.scrollIntoViewIfNeeded();
    return;
  }
  if (name === 'subscription-error') {
    await subscription.getByRole('button', {name: 'Проверить и обновить', exact: true}).click();
    await visible(subscription.getByRole('alert').filter({hasText: expect}));
    check((await subscription.innerText()).includes('Токен не принят'), 'missing rejected state');
    check(await overview.getByRole('button', {name: /Внимание.*Codex/}).isVisible(), 'overview hides the closed provider');
    const heights = await subscription.getByRole('button').evaluateAll(all => all.map(el => el.getBoundingClientRect().height));
    check(heights.length === 3 && heights.every(height => height >= 36), 'controls are too small');
    await subscription.scrollIntoViewIfNeeded();
    return;
  }
  if (name === 'many-long') {
    const rows = claude.getByRole('button', {name: /^Открыть preview-\d+-a{48}@example\.com$/});
    await visible(rows.nth(expect - 1));
    check(await rows.count() === expect, 'wrong number of long accounts');
    const addresses = (await rows.allInnerTexts()).map(text => text.match(/preview-\d+-a{48}@example\.com/)?.[0]);
    check(addresses.every(Boolean) && new Set(addresses).size === expect, 'missing or repeated addresses');
    await rows.first().scrollIntoViewIfNeeded();
    return;
  }
  if (name === 'codex-cache') {
    const codex = page.locator('#pool-provider-codex');
    await codex.getByRole('button', {name: 'Открыть snapshot@example.com', exact: true}).click();
    const day = codex.getByRole('region', {name: 'Кэш Codex за 24 часа'});
    await visible(day);
    const text = await day.innerText();
    check(text.includes(expect) && text.includes('41,2% из кэша') && text.includes('не измерено'), 'the card does not show the cache of each key');
    await day.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'models') {
    const models = page.getByRole('region', {name: 'Модели без подтверждения: OpenCode Go', exact: true});
    await visible(models.getByText(expect, {exact: true}));
    const allow = models.getByRole('button', {name: /^Разрешить example-large: Чат-/});
    await models.getByRole('combobox', {name: 'Открыть на'}).selectOption({label: '4 часа'});
    await allow.click();
    const close = models.getByRole('button', {name: /^Закрыть сейчас example-large: Чат-/});
    await visible(close);
    check(await allow.count() === 0, 'an opened model still stands among the refusals');
    await close.click();
    await close.waitFor({state: 'detached'});
    await visible(models.getByText('ключ laptop · Example project', {exact: false}));
    await models.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'team-keys') {
    await claude.getByRole('button', {name: 'Открыть snapshot@example.com', exact: true}).click();
    const note = claude.getByRole('note', {name: expect});
    await visible(note);
    const text = await note.innerText();
    check(text.includes('Ключи команды (3) продолжают работать') && text.includes('Со своим пределом остатка: 1.') &&
      text.includes('Порог действует и на ключи команды (1)'), 'the card does not explain the team keys');
    await note.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'exit-fixed') {
    const cursor = page.locator('#pool-provider-cursor');
    await cursor.getByRole('button', {name: 'Открыть snapshot@example.com', exact: true}).click();
    const card = cursor.getByRole('region', {name: 'snapshot@example.com'});
    await card.locator('summary').filter({hasText: 'Доступ и маршрут'}).click();
    const block = card.getByRole('region', {name: 'Выходной профиль'});
    await visible(block.getByText('Текущий маршрут Pooler', {exact: true}));
    check(await block.getByText(expect, {exact: true}).isVisible(), 'no reason for the fixed exit');
    check(await block.locator('select, input, button').count() === 0, 'a control that never works');
    await block.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'exit-unavailable') {
    await claude.getByRole('button', {name: 'Открыть snapshot@example.com', exact: true}).click();
    const card = claude.getByRole('region', {name: 'snapshot@example.com'});
    await visible(card.getByRole('alert').filter({hasText: expect}));
    await card.locator('summary').filter({hasText: 'Доступ и маршрут'}).click();
    const exits = card.getByLabel('Выходной профиль');
    await visible(card.getByText(/^Поддерживаемые машины: example-server, 1 без известного имени\./));
    check((await exits.locator('option').allInnerTexts()).slice(1).join() === 'Управляемый выход north,Управляемый выход south', 'exits not told apart');
    check(!/Assigned account|Managed exit|host_example/.test(await card.innerText()), 'internal text on the card');
    await exits.scrollIntoViewIfNeeded();
    return;
  }
  if (name === 'status-fail') {
    const row = claude.getByRole('button', {name: 'Открыть snapshot@example.com', exact: true});
    await visible(remaining(row));
    await visible(overview.getByText('всё в норме', {exact: true}));
    await page.evaluate(() => window.refreshStatus());
    // One failed reading, and then its quick repeat, change nothing on the page.
    await page.clock.runFor(2_000);
    check(await page.getByText(expect).count() === 0, 'a short failure is reported');
    check(await page.getByRole('alert').count() === 0, 'a short failure is shown as an error');
    await page.clock.runFor(60_000);
    await visible(page.getByRole('status').filter({hasText: expect}));
    check(await page.getByText(expect).count() === 1, 'the same line twice');
    check(await page.getByRole('alert').count() === 0, 'old data is shown as an error');
    check(await remaining(row).isVisible(), 'cached card disappeared');
    check(await page.getByRole('button', {name: 'Открыть native@example.com', exact: true}).isVisible(), 'Antigravity accounts disappeared');
    return;
  }
  if (name === 'first-fail') {
    await visible(page.locator('#pool-provider-agy').getByRole('alert').filter({hasText: expect}));
    check(await remaining(claude.getByRole('button', {name: 'Открыть claude@example.com', exact: true})).isVisible(), 'other accounts disappeared');
    return;
  }

  const agy = page.locator('#pool-provider-agy');
  if (name === 'admissions' || name === 'server') {
    const rows = agy.getByRole('button', {name: /^Открыть [a-z-]+@example\.com$/});
    await visible(rows.nth(expect.length - 1));
    const texts = await rows.allInnerTexts();
    check(texts.length === expect.length && expect.every((state, index) => texts[index].includes(state)), 'wrong state of an account');
    if (name === 'server') check(texts.filter(text => /5Ч[^]*Осталось \d+%[^]*7Д[^]*Осталось \d+%/.test(text)).length === 5, 'scales without the numbers of the server');
    check(!/исполнител|аренд|executor|native/i.test(texts.join()), 'internal words in a row');
    await rows.first().scrollIntoViewIfNeeded();
    return;
  }
  if (name === 'english') return englishChecks(page, expect, check);
  const row = page.getByRole('button', {name: 'Открыть native@example.com', exact: true});
  await visible(row);
  if (name === 'providers') {
    // The same scales, labels and controls for every provider.
    const labels = [];
    for (const [id, email] of [['claude', 'claude'], ['codex', 'codex'], ['agy', 'native']]) {
      const section = page.locator(`#pool-provider-${id}`);
      const item = section.getByRole('button', {name: `Открыть ${email}@example.com`, exact: true});
      const text = await item.innerText();
      check(/5Ч[^]*21%[^]*Осталось 79%[^]*7Д[^]*63%[^]*Осталось 37%/.test(text), `other scales for ${id}`);
      labels.push((await section.getByRole('button', {name: 'Добавить аккаунт', exact: true}).count()) === 1);
    }
    check(labels.every(Boolean), 'another way to add an account');
    check((await agy.innerText()).includes(expect), 'no reason or time for the second account');
    const star = page.getByRole('link', {name: 'Звезда на GitHub', exact: true});
    await page.keyboard.press('Tab');
    check(await star.evaluate(link => document.activeElement === link && getComputedStyle(link).boxShadow !== 'none'),
      'the keyboard does not reach the repository link first');
    check(/Текущий[^]*использован 5 мин назад/.test(await row.innerText()), 'no current account or its last start');
    await agy.evaluate(element => element.scrollIntoView({block: 'end', behavior: 'instant'}));
    return;
  }
  if (name === 'google-card') {
    // One card for every provider: the same blocks and fields in the same order, and one block for the rest.
    const seen = {};
    for (const [id, email] of [['claude', 'claude'], ['cursor', 'cursor'], ['devin', 'devin'], ['agy', 'native']]) {
      const section = page.locator(`#pool-provider-${id}`);
      await section.getByRole('button', {name: `Открыть ${email}@example.com`, exact: true}).click();
      const card = section.getByRole('region', {name: `${email}@example.com`});
      await visible(card);
      if (id === 'agy') await visible(card.getByText(expect, {exact: true}));
      seen[id] = (await card.locator(':scope > details > summary').evaluateAll(all => all.map(item => [...item.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent).join('').trim())));
      for (const block of ['Доступ и маршрут', 'Аккаунт и действия', 'Диагностика']) await card.locator('summary').filter({hasText: block}).click();
      for (const field of ['Выходной профиль', 'Одновременная работа', 'Индивидуальные настройки', 'Использовать до исчерпания', 'Обновить квоты', 'Квоты обновлены'])
        await visible(card.getByText(field, {exact: true}).first());
      // The same first button for every provider, and it stays under the finger while it works.
      const actions = card.locator('details').filter({has: page.locator('summary', {hasText: 'Аккаунт и действия'})}).locator('button');
      check((await actions.first().innerText()).trim() === 'Обновить квоты' && /^Ещё/.test((await actions.nth(1).innerText()).trim()), `another first action for ${id}`);
      if (id === 'devin' || id === 'agy') {
        await actions.first().click();
        await visible(card.getByRole('status').filter({hasText: 'Новых данных нет'}));
      }
    }
    check(seen.claude.join() === 'Доступ и маршрут,Аккаунт и действия,Особенности Claude,Диагностика', 'another order of blocks');
    check(seen.agy.join().replace('Antigravity', 'Claude') === seen.claude.join(), 'the Google card has other blocks');
    check(seen.devin.join() === seen.cursor.join(), 'the Devin card has other blocks');
    check(seen.cursor.join() === seen.claude.filter(block => !block.startsWith('Особенности')).join(), 'an empty block of a provider');
    const card = agy.getByRole('region', {name: 'native@example.com'});
    await card.locator('summary').filter({hasText: 'Особенности Antigravity'}).click();
    check((await card.locator('details').filter({hasText: 'Особенности Antigravity'}).locator('h3').allInnerTexts()).join()
      === 'Приоритетные треды,Кто может запускать,Машина входа,Проверка доступа,Имя аккаунта', 'other things of the provider');
    await card.evaluate(element => element.scrollIntoView({block: 'start', behavior: 'instant'}));
    return;
  }
  if (name === 'google-exit') {
    await row.click();
    const card = agy.getByRole('region', {name: 'native@example.com'});
    // As with every prepared account, the first thing offered is to sign in.
    await visible(card.getByText('Ожидает входа', {exact: true}));
    await visible(card.getByRole('button', {name: 'Войти в аккаунт', exact: true}));
    await card.locator('summary').filter({hasText: 'Доступ и маршрут'}).click();
    const picker = card.getByLabel('Выходной профиль');
    await visible(picker);
    check(await picker.locator('option').count() === 2, 'an older version of the exit is offered');
    await picker.selectOption('example-exit');
    await card.locator('summary').filter({hasText: 'Особенности Antigravity'}).click();
    await visible(card.getByText(expect));
    await picker.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'google-connect') {
    const add = agy.getByRole('button', {name: 'Добавить аккаунт', exact: true}), dialog = page.getByRole('dialog');
    await add.click();
    await visible(dialog.getByRole('heading', {name: 'Новый аккаунт Antigravity'}));
    check(await dialog.getByRole('checkbox', {checked: true}).count() === 2, 'not every machine is chosen at first');
    await dialog.getByRole('button', {name: 'Продолжить', exact: true}).click();
    // Left in the middle and opened again, it goes on with the same account.
    await dialog.getByRole('button', {name: 'Закончить позже', exact: true}).click();
    await add.click();
    await visible(dialog.getByText('Подключение не закончено', {exact: true}));
    await dialog.getByRole('button', {name: 'Продолжить', exact: true}).first().click();
    for (const machine of [0, 1]) {
      const step = dialog.locator('ol > li').nth(machine);
      await step.getByRole('button', {name: 'Войти', exact: true}).click();
      await visible(step.getByLabel('Ссылка авторизации Antigravity'));
      const code = step.getByLabel(/^2\./), finish = step.getByRole('button', {name: 'Завершить вход', exact: true});
      if (machine === 0) {
        await code.fill('example');
        await finish.click();
        await visible(step.getByRole('alert'));
        check(await code.inputValue() === '', 'the code stays in the field');
      }
      await code.fill('code-for-someone');
      await finish.click();
      await visible(step.getByText('Модели: видны', {exact: true}));
    }
    await visible(dialog.getByRole('status').filter({hasText: 'Готово, аккаунт работает'}));
    await dialog.getByRole('button', {name: 'Готово', exact: true}).click();
    const made = agy.getByRole('button', {name: 'Открыть someone@example.com', exact: true});
    await visible(made);
    const names = await agy.getByRole('button', {name: /^Открыть карточку: /}).evaluateAll(all => all.map(item => item.getAttribute('aria-label')));
    check(names.length === 2, `other accounts than expected: ${names.join()}`);
    await made.click();
    const card = agy.getByRole('region', {name: 'someone@example.com'}), summary = card.locator('summary').filter({hasText: 'Подключение по машинам'});
    await visible(summary.getByText('всё в порядке', {exact: true}));
    await summary.click();
    await visible(card.getByText(expect, {exact: true}));
    await summary.evaluate(element => element.scrollIntoView({block: 'start', behavior: 'instant'}));
    return;
  }
  if (name === 'google-ultra') {
    const plan = page.getByRole('region', {name: 'Google AI Ultra'}), dialog = page.getByRole('dialog');
    await visible(plan.getByText('Не подключён', {exact: true}));
    await plan.getByRole('button', {name: 'Войти', exact: true}).click();
    await visible(dialog.getByLabel('Ссылка авторизации Google AI Ultra'));
    const address = dialog.getByLabel(/^2\. Вставьте адрес страницы/), finish = dialog.getByRole('button', {name: 'Завершить вход', exact: true});
    await address.fill('http://127.0.0.1:41234/');
    await finish.click();
    await visible(dialog.getByRole('alert').filter({hasText: 'Это не адрес страницы после входа.'}));
    check(await address.inputValue() === '', 'the address stays in the field');
    await address.fill('http://127.0.0.1:41234/oauth2callback?state=example&code=example');
    await finish.click();
    await visible(dialog.getByRole('heading', {name: 'Вход выполнен'}));
    await dialog.getByRole('button', {name: 'Готово', exact: true}).click();
    await visible(plan.getByText(expect));
    await plan.getByRole('button', {name: 'Разрешённые проекты: 0', exact: true}).click();
    await plan.getByRole('switch', {name: 'Разрешить Google AI Ultra в проекте Example project', exact: true}).click();
    await visible(plan.getByRole('button', {name: 'Разрешённые проекты: 1', exact: true}));
    await plan.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'closed-chats') {
    await agy.getByRole('button', {name: 'Действия: native@example.com', exact: true}).click();
    await page.getByRole('menuitem', {name: 'Выключить', exact: true}).click();
    const forgets = 'Прежний разговор агент помнить не будет, сначала прочитает ленту и файлы чата.';
    const question = page.getByRole('dialog', {name: 'Выключить native@example.com?'});
    await visible(question.getByText('Чатов на этом аккаунте: 4.', {exact: true}));
    check(await question.getByRole('listitem').count() === 4, 'a chat is not named');
    await visible(question.getByText(forgets, {exact: true}));
    // The buttons are off while the page reads the accounts again.
    await visible(question.locator('button:enabled').filter({hasText: 'Выключить и перенести'}));
    await question.getByRole('button', {name: 'Только выключить', exact: true}).click();
    await visible(row.getByText('Выключен', {exact: true}));
    check(await question.count() === 0, 'the question stays after its answer');
    await visible(row.getByText('Чатов ждут: 4', {exact: true}));
    // On a phone BB keeps a closed menu inert below the screen. The runner would measure it as a part of the page.
    await page.evaluate(() => document.querySelectorAll('[data-persistent-drawer-content][inert]').forEach(menu => menu.remove()));
    await row.click();
    const card = agy.getByRole('region', {name: 'native@example.com'}), waiting = card.getByRole('region', {name: 'Чаты, которые ждут этот аккаунт'});
    await visible(card.getByText(expect, {exact: true}));
    await visible(waiting.getByText('Чатов ждут: 4.', {exact: true}));
    // One of them has a process that cannot be asked to stop.
    await waiting.getByRole('button', {name: 'Перенести все (3)', exact: true}).click();
    await visible(waiting.getByText(forgets, {exact: true}));
    await waiting.getByRole('checkbox', {name: 'Повторить сорвавшийся ход', exact: true}).uncheck();
    await waiting.getByRole('button', {name: 'Перенести чаты (3)', exact: true}).click();
    await visible(waiting.getByText('Чатов ждут: 1.', {exact: true}));
    await visible(waiting.getByText(/^Перенесено чатов: 3\./));
    await agy.getByRole('button', {name: 'Свернуть карточку: native@example.com', exact: true}).click();
    await visible(row.getByText('Чатов ждут: 1', {exact: true}));
    return;
  }
  if (name === 'priority-threads') {
    check(!/Сеансы|Приоритетным/.test(await row.innerText()), 'the row has words of its own');
    await row.click();
    await agy.locator('summary').filter({hasText: 'Особенности Antigravity'}).click();
    await visible(page.getByText('Держим свободными: 5 из 24', {exact: true}));
    await page.getByRole('button', {name: 'Настроить', exact: true}).click();
    const form = page.getByRole('region', {name: 'Приоритетные треды'});
    const slots = form.getByLabel('Сколько сеансов держать свободными');
    await visible(slots);
    check(await slots.inputValue() === '5' && await slots.locator('option').count() === 24, 'wrong numbers offered');
    const chosen = form.getByRole('checkbox', {checked: true});
    await visible(chosen.first());
    check(await chosen.count() === 5 && await form.getByRole('checkbox').count() === 9, 'wrong threads offered');
    check((await form.innerText()).includes('в архиве BB'), 'a chosen thread hides that BB archived it');
    check(await form.getByRole('searchbox', {name: 'Найти тред'}).evaluate(input => {
      const style = getComputedStyle(input), hint = document.createElement('canvas').getContext('2d');
      hint.font = `${style.fontSize} ${style.fontFamily}`;
      return hint.measureText(input.placeholder).width <= input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    }), 'the search hint is cut off');
    const idle = form.getByText(/^Сеансов больше, чем выбранных тредов/);
    await visible(idle);
    check((await idle.innerText()).includes('(4)'), 'the archived thread counted as taking a session');
    await slots.selectOption('6');
    await form.getByRole('button', {name: 'Выбрать всех дирижёров', exact: true}).click();
    await visible(form.getByText('Выбрано тредов: 7 из 32', {exact: true}));
    await visible(form.getByText('Остальным доступно не больше 18 из 24.', {exact: true}));
    check(await idle.count() === 0, 'two more threads did not fill the free sessions');
    const changes = form.getByRole('status', {name: 'Несохранённые изменения'});
    check(/было 5, станет 6[^]*Дирижёр \(Витрина[^]*; Дирижёр \(Биллинг/.test(await changes.innerText()), 'changes do not tell threads with one title apart');
    await form.getByRole('button', {name: 'Сохранить', exact: true}).click();
    await visible(form.getByRole('status').filter({hasText: expect}));
    check(await chosen.count() === 7 && await slots.inputValue() === '6', 'saved settings not shown');
    await visible(page.getByText('Держим свободными: 6 из 24', {exact: true}));
    check(!/thread-(saved|conductor|other)/.test(await form.innerHTML()), 'thread identifiers on the page');
    // The whole form on a desktop screenshot, its result on a phone.
    await form.evaluate(element => element.scrollIntoView({block: 'end', behavior: 'instant'}));
    return;
  }
  await row.scrollIntoViewIfNeeded();
  const text = await row.innerText();
  check(text.toLowerCase().includes(expect.toLowerCase()), name + ': missing ' + expect);
  const fresh = name === 'fresh';
  check((await overview.innerText()).includes('всё в норме') === (fresh || name === 'never'), 'incorrect overview health');
  if (name === 'never') {
    check(!/\d%/.test(text), 'invented quota');
    return;
  }
  check(await remaining(row).isVisible() && text.includes('Осталось 37%'), 'missing quota windows');
  check((text.match(/устарело/gi) ?? []).length === (fresh ? 0 : 2), 'misleading snapshot freshness');
}
