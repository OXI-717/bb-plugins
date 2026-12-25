const visible = locator => locator.waitFor({state: 'visible'});
const remaining = row => row.getByText('Осталось 79%', {exact: true});

export async function checks(page, {name, expect}, check) {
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
    await visible(overview.getByRole('alert').filter({hasText: expect}));
    check(await page.getByText('Ошибка обновления статуса', {exact: true}).isVisible(),
      'expected refresh failure not reported');
    check(await remaining(row).isVisible(), 'cached card disappeared');
    check(!/всё в норме|Готово аккаунтов|HTTP-запросы/.test(await overview.innerText()),
      'cached status presented as current');
    check(!/Обновлено/.test(await row.innerText()), 'cached quota presented as fresh');
    return;
  }

  const row = page.getByRole('button', {name: 'Открыть native@example.com', exact: true});
  await visible(row);
  if (name === 'google-exit') {
    await page.locator('#pool-provider-agy').getByRole('button', {name: 'Добавить аккаунт', exact: true}).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Имя аккаунта Google').fill('native@example.com');
    await dialog.getByRole('button', {name: 'Добавить', exact: true}).click();
    const form = page.getByRole('region', {name: 'Выходной узел'});
    const picker = form.getByLabel('Выходной профиль Google');
    await visible(picker);
    check(await dialog.count() === 0, 'the dialog stays open after adding');
    check(await picker.locator('option').count() === 2, 'an older version of the exit is offered');
    await picker.selectOption('example-exit');
    await visible(form.getByText(expect));
    await form.evaluate(element => element.scrollIntoView({block: 'center', behavior: 'instant'}));
    return;
  }
  if (name === 'priority-threads') {
    const summary = await row.innerText();
    check(summary.includes('19 / 24') && summary.includes('Приоритетным тредам: 5'), 'row does not explain the free sessions');
    await row.click();
    await page.getByRole('button', {name: 'Приоритетные треды', exact: true}).click();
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
  check(text.includes(expect), name + ': missing ' + expect);
  const fresh = name === 'fresh';
  check((await overview.innerText()).includes('всё в норме') === fresh, 'incorrect overview health');
  if (name === 'never') {
    check(!/%|Обновлено|Устаревший снимок/.test(text) && await row.locator('time').count() === 0,
      'invented quota or timestamp');
    return;
  }
  check(await remaining(row).isVisible() && text.includes('Осталось 37%'), 'missing quota windows');
  check(text.includes('Обновлено') === fresh && text.includes('Устаревший снимок') === !fresh,
    'misleading snapshot freshness');
  check(text.includes('Не удалось получить свежие квоты') === (name === 'quota-error'),
    'incorrect collection error');
  const observed = name === 'stale' ? '11:54' : '11:59';
  const timestamp = row.locator('time[datetime="2026-01-01T' + observed + ':00.000Z"]');
  check(await timestamp.isVisible() && (await timestamp.innerText()).includes(
    (name === 'stale' ? '14:54' : '14:59') + ' МСК'), 'missing or incorrect observation time');
}
