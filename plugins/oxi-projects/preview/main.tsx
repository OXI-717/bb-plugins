import {loadPluginApp, renderSlot} from '@get-bb/plugin-sdk/testing/app';
import {answer, methods} from './language-fixture';

const params = new URLSearchParams(location.search);
const scenario = params.get('scenario') ?? 'default';
document.documentElement.classList.add(params.get('theme') === 'dark' ? 'dark' : 'light');

const marks = {
  config: {enabled: true, hosts: {host_a: {kind: 'local'}}}, revision: 'a'.repeat(64), error: null,
  hosts: [{id: 'host_a', name: 'Example laptop'}, {id: 'host_b', name: 'Example server'}]
};
const app = await loadPluginApp(() => import('../app'));
// ?panel=<name>: one panel of language-scenes.tsx, in the language of the browser.
const shown = params.has('panel') ? (await import('./language-scenes')).scenes[params.get('panel')!] : undefined;
// The host renders every registered section under its own title, in registration order.
const Settings = () => <main data-bb-plugin="oxi-projects">
  <h1>OXI Projects</h1>
  {app.settingsSections.map(({id, title, description, component: Section}) =>
    <section key={id}><h2>{title}</h2><p className="host-description">{description}</p><Section/></section>)}
</main>;
// ?board=<name>: one state of the task board from board-scenes.tsx.
const board = params.has('board') ? await import('./board-scenes') : undefined;
const slot = board ? board.openBoard(app, board.boards[params.get('board')!]!) : shown ? renderSlot({component: () => <div data-bb-plugin="oxi-projects">{shown.element}</div>} as never, {}, {
  context: {projectId: 'proj_example', threadId: 'thr_example'},
  settings: {threadMachineMarks: JSON.stringify({enabled: true, hosts: {host_a: {kind: 'local'}}})},
  sidebarThreads: {threads: [{id: 'thr_known', host: {id: 'host_a', name: 'Example laptop'}}]},
  rpc: Object.fromEntries(methods.map(method => [method, async (input: unknown) => answer(shown.scene, method, input)]))
} as never) : renderSlot({component: Settings} as never, {}, {
  context: {projectId: 'proj_example'},
  rpc: {
    machineMarksRead: () => {
      if (scenario === 'loading') return new Promise(() => {});
      if (scenario === 'error') throw new Error('Synthetic outage');
      return marks;
    }
  }
} as never);
document.getElementById('root')!.append(slot.container);
