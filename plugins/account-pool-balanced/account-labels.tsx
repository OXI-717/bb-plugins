import type {QuotaFailure} from './src/contracts.js';
import {copy, type Copy} from './copy';
import {readUiLanguage} from './ui-language';

const httpStatus = (error: string) => /\bHTTP (\d{3})\b/.exec(error)?.[1];
const withStatus = (error: string) => { const status = httpStatus(error); return status ? ` (HTTP ${status})` : ''; };
const activeCopy = (t?: Copy) => t ?? copy[readUiLanguage()];

/** The localized text for an error that the pool itself wrote, or null for any other text. */
export function knownAccountError(error: string, t?: Copy): string | null {
  const labels = activeCopy(t).labels;
  if (error.startsWith('Assigned account egress unavailable')) return labels.egressUnavailable;
  if (error.startsWith('[OAUTH_REAUTH_REQUIRED]')) return labels.reauthRequired(withStatus(error));
  if (error === 'OpenAI returned HTTP 401 after OAuth refresh.') return labels.openai401;
  if (error.startsWith('[API_KEY_EXPIRED]')) return labels.apiKeyExpired;
  if (error.startsWith('[API_KEY_REJECTED]')) return labels.apiKeyRejected;
  return null;
}

/** Other stored texts come from providers and the system. They can name accounts and files, so the page does not repeat them. */
export function accountErrorText(error: string, t?: Copy): string {
  const resolved = activeCopy(t);
  return knownAccountError(error, resolved) ?? resolved.labels.genericError(withStatus(error));
}

/** Why the quota of an account is not known, as the end of «Ошибка сбора квот: …». */
export const quotaFailureText = ({reason, httpStatus}: QuotaFailure, t?: Copy) =>
  activeCopy(t).labels.quotaFailures[reason] + (httpStatus === undefined ? '' : ` (HTTP ${httpStatus})`);

type Profile = {id: string; version: number; label: string};
/** Provisioning scripts name an exit with this English phrase and the name of its node. */
const PREPARED = /^managed exit\b[\s:·–—-]*/iu;
/** The server names the exit of a proxy that was entered for one account with this word and its host. */
const OWN_PROXY = /^Прокси (\S+)$/u;
/** A hexadecimal or BB identifier instead of a name. */
const IDENTIFIER = /^(?:(?=[a-f-]*\d)[\da-f]{8,}(?:-[\da-f]+)*|(?:host|env|proj|thr)_[\da-z]+)$/iu;

/** What to call each profile version. The operator's name wins, equal generated names are numbered in the order of the profiles. */
export function exitNames(profiles: readonly Profile[], given: Readonly<Record<string, string>> = {}, t?: Copy): Map<string, string> {
  const labels = activeCopy(t).labels;
  const names = new Map<string, string>(), ids = new Map<string, Set<string>>();
  for (const {id, version, label} of profiles) {
    const key = `${id}:${version}`, node = label.replace(PREPARED, '').trim();
    const proxy = id.startsWith('proxy-') && !given[key] && OWN_PROXY.exec(label);
    if (proxy) { names.set(key, labels.proxyNamed(proxy[1]!)); continue; }
    if (given[key] || node === label.trim()) { names.set(key, given[key] ?? label); continue; }
    const name = !node || node === id || IDENTIFIER.test(node) ? labels.managedExit : labels.managedExitNode(node);
    const same = ids.get(name) ?? new Set<string>();
    ids.set(name, same.add(id));
    const place = [...same].indexOf(id) + 1;
    names.set(key, place > 1 ? `${name} · ${place}` : name);
  }
  return names;
}

/** Machines by name. A machine without one is counted: its identifier would tell the owner nothing. */
export function machineNames(hostIds: readonly string[], hosts: ReadonlyArray<{hostId: string; hostName: string | null}>, t?: Copy): string {
  const labels = activeCopy(t).labels;
  const names = hostIds.flatMap(id => hosts.find(host => host.hostId === id)?.hostName ?? []);
  const unnamed = hostIds.length - names.length;
  return [...names, ...(unnamed ? [labels.unnamedMachines(unnamed)] : [])].join(', ');
}
