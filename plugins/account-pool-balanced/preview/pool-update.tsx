/** Render the version card, selected accounts and technical details. */
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {readFileSync} from 'node:fs';
import {PoolSelectedAccounts, PoolTechnicalDetails, PoolUpdatePanel} from '../pool-update-panel';
(globalThis as typeof globalThis & {React:typeof React}).React=React;
const content=<main data-bb-plugin="account-pool-balanced" className="space-y-6">
  <PoolUpdatePanel/>
  <PoolSelectedAccounts accounts={[
    {provider:'Codex',account:'long-account-address@example.com'},
    {provider:'Antigravity',account:'antigravity@example.com'},
    {provider:'Claude',account:'Не выбран'},
  ]}/>
  <PoolTechnicalDetails>
    Хаб принимает · 3 в работе · используют worker-1, worker-2, scheduler
  </PoolTechnicalDetails>
</main>;
const css=readFileSync(new URL('./theme.css',import.meta.url),'utf8')+readFileSync(new URL('../dist/app.css',import.meta.url),'utf8');
process.stdout.write('<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pool update controls</title><style>'+css+'body{font-family:system-ui;margin:24px auto;padding:0 16px;max-width:760px;background:#fff;color:#202124;--border:#d9dde3;--muted-foreground:#596575;--primary:#272a30;--primary-foreground:#fff;--foreground:#202124;--background:#fff;--radius:.5rem}</style>'+renderToStaticMarkup(content)+'</html>');
