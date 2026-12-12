import type { FunctionComponent } from 'react';
import { useCallback } from 'react';
import * as sdk from '@get-bb/plugin-sdk/app';
import type { TaskLinkTarget } from './task-links';

export type ThreadPanelProps = { threadId: string; params: unknown };
export type HeaderProps = { threadId: string; projectId: string; isCompactViewport: boolean };
type Header = { id: string; title: string; component: FunctionComponent<HeaderProps> };
type Panel = {
  id: string;
  title: string;
  icon: 'Target';
  layout: 'flush';
  component: FunctionComponent<ThreadPanelProps>;
};
type ThreadTab = { context: { kind: 'thread' }; availability: 'action' };
type Slots = sdk.PluginAppBuilder['slots'];

const threadTab: ThreadTab = { context: { kind: 'thread' }, availability: 'action' };

export function registerThreadPanel(slots: Slots, panel: Panel) {
  if ('experimental_tab' in slots && typeof slots.experimental_tab === 'function') {
    slots.experimental_tab({ ...threadTab, ...panel });
    return;
  }
  if ('threadPanelAction' in slots && typeof slots.threadPanelAction === 'function') {
    slots.threadPanelAction(panel);
    return;
  }
  throw new Error('Thread tabs unavailable');
}

// Both supported hosts retain this component slot at runtime. A menu action
// cannot render the machine badge or restore a pinned panel on mount.
export function registerHeader(slots: Slots, header: Header) {
  if ('experimental_threadHeaderAction' in slots && typeof slots.experimental_threadHeaderAction === 'function') {
    slots.experimental_threadHeaderAction(header);
  }
}

type OpenPanel = { actionId: string; title: string; params?: TaskLinkTarget };

export function useOpenThreadPanel() {
  const panel = sdk.experimental_useAppPanel();
  const navigation = sdk.useBbNavigate();
  return useCallback(({actionId, title, params}: OpenPanel) => {
    if ('openTab' in panel && typeof panel.openTab === 'function') {
      return panel.openTab({tab: {...threadTab, id: actionId}, title, ...(params && {params})});
    }
    return 'openThreadPanel' in navigation && typeof navigation.openThreadPanel === 'function'
      && navigation.openThreadPanel({actionId, title, params});
  }, [panel, navigation]);
}

type MentionWriter = {
  insert?(mention: sdk.PluginComposerMention): void;
  insertMention?(mention: sdk.PluginComposerMention): void;
};

export function insertIssueMention(composer: MentionWriter, mention: sdk.PluginComposerMention) {
  if (composer.insert) composer.insert(mention);
  else if (composer.insertMention) composer.insertMention(mention);
  else throw new Error('Composer does not support issue mentions');
}

type LegacyView = { run: { isSubmitting: boolean } };
type LegacyComposer = { useComposerView?: () => LegacyView };

// The hook set is constant within one mounted BB runtime.
export function useIssueComposer() {
  const composer = sdk.useComposer();
  const submitting = 'isSubmitting' in composer ? composer.isSubmitting
    : (sdk as LegacyComposer).useComposerView?.().run.isSubmitting;
  return {
    scope: composer.scope,
    text: composer.text,
    isSubmitting: submitting !== false,
    focus: () => composer.focus(),
    insert(mention: sdk.PluginComposerMention) {
      insertIssueMention(composer, mention);
    }
  };
}
