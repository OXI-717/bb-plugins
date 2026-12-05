// @vitest-environment jsdom
import React from 'react';
import {expect, it, vi} from 'vitest';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {loadPluginApp} from '@get-bb/plugin-sdk/testing/app';
await loadPluginApp(()=>import('../app'));
const {Editor} = await import('./app');

it('accepts a valid first account for a new repository without discovered logins', async () => {
 const save = vi.fn(async()=>{});
 render(<Editor initial={{id:'sample',name:'Sample',bbProjectId:'proj_test',autopilotProject:null,repositories:[]}} accounts={[]} onCancel={()=>{}} onSave={save}/>);
 fireEvent.click(screen.getByText('Добавить репозиторий'));
 fireEvent.change(screen.getByLabelText('Репозиторий 1'),{target:{value:'example/sample'}});
 const account = screen.getByLabelText('Аккаунт 1');
 fireEvent.change(account,{target:{value:'invalid account'}});
 fireEvent.click(screen.getByText('Сохранить проект'));
 expect(save).not.toHaveBeenCalled();
 fireEvent.change(account,{target:{value:'example-user'}});
 fireEvent.click(screen.getByText('Сохранить проект'));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({repositories:[{repo:'example/sample',account:'example-user'}]})));
});
