import {useOpenThreadPanel} from './sdk-compat';
import {type PluginMessageDirectiveProps} from '@get-bb/plugin-sdk/app';
import {useState} from 'react';
import {useCopy} from './use-copy';
import {parseTaskLink, TASK_DETAIL_PANEL_ID} from './task-links';

export function ProjectTaskLink({attributes, source}: PluginMessageDirectiveProps) {
  const openThreadPanel = useOpenThreadPanel();
  const t = useCopy();
  const [failed, setFailed] = useState(false);
  const target = parseTaskLink(attributes);
  if (!target) return <span>{source}</span>;
  let label = target.locator;
  try { if (attributes.label) label = decodeURIComponent(attributes.label).slice(0, 120); } catch { /* Invalid label: show locator. */ }
  const locatorLabel = label.length > 80 ? `${label.slice(0, 77)}…` : label;
  return <span className="inline-flex flex-col items-start gap-1"><button
    type="button"
    className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm text-primary hover:bg-accent"
    title={t.thread.linkTitle(target.projectId, target.source, target.locator)}
    onClick={() => {
      const opened = openThreadPanel({actionId:TASK_DETAIL_PANEL_ID,title:locatorLabel,params:target});
      setFailed(!opened);
    }}
  >{t.thread.openTask(locatorLabel)}</button>{failed && <span role="alert" className="text-xs text-destructive">{t.messages.noSidePanel}</span>}</span>;
}
