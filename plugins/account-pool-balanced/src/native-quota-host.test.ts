import {chmodSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {collectNativeQuota} from './native-quota-host.js';

const machine=vi.hoisted(()=>({platform:'linux',home:''}));
vi.mock('node:os',async original=>({...await original<typeof import('node:os')>(),
  platform:()=>machine.platform,homedir:()=>machine.home}));

const account={hostId:'host-one',executorId:'agy-one',accountId:'google-one'};
const target={...account,reading:'11111111-1111-4111-8111-111111111111'};
const report={...account,schema:'oxi/native-account-quota/1',observedAt:1_800_000_000_000,rows:[
  {group:'Gemini Pro',window:'fiveHour',remainingPercent:10,resetAt:1_800_000_001_000},
  {group:'Gemini Pro',window:'weekly',remainingPercent:80,resetAt:1_800_000_002_000},
]};
const never=new AbortController().signal;

beforeEach(()=>{
  machine.platform='linux';
  machine.home=mkdtempSync(path.join(tmpdir(),'agy-quota-'));
  mkdirSync(path.join(machine.home,'.local/bin'),{recursive:true});
});
afterEach(()=>rmSync(machine.home,{recursive:true,force:true}));
function launcher(body:string){
  const file=path.join(machine.home,'.local/bin/agy-managed');
  writeFileSync(file,`#!/bin/sh\n${body}\n`);
  chmodSync(file,0o700);
}

it('reads the quota through the launcher',async()=>{
  launcher(`[ "$*" = "quota agy-one" ] && [ "$OXI_AGY_NATIVE_QUOTA_READING" = "${target.reading}" ] && printf '%s' '${JSON.stringify(report)}'`);
  expect(await collectNativeQuota(target,never)).toEqual(report);
});

it('names the account to the launcher, which chooses the profile and the exit by it',async()=>{
  launcher(`[ "$OXI_AGY_NATIVE_ACCOUNT" = "google-one" ] || exit 70; printf '%s' '${JSON.stringify(report)}'`);
  expect(await collectNativeQuota(target,never)).toEqual(report);
});

it('does not run anything on another system',async()=>{
  machine.platform='darwin';
  launcher(`printf '%s' '${JSON.stringify(report)}'`);
  expect(await collectNativeQuota(target,never)).toEqual({failure:'unsupported-machine'});
});

it.each([
  'Managed usage requires an exact enrolled Linux executor',
  'Pooler executor has no unique configured account profile',
])('says that the account has no profile on the machine: %s',async text=>{
  launcher(`echo '${text}' >&2; exit 70`);
  expect(await collectNativeQuota(target,never)).toEqual({failure:'profile-missing'});
});

it('names a missing launcher',async()=>{
  expect(await collectNativeQuota(target,never)).toEqual({failure:'launcher-missing'});
});

it.each([
  ['guard-denied','guard-denied'],['profile-missing','profile-missing'],['client-failed','client-failed'],
  ['queue-timeout','admission-failed'],['other','admission-failed'],
])('passes the reason of the launcher on: %s',async(named,failure)=>{
  launcher(`echo 'private text' >&2; echo 'AGY session-refused reason=${named}' >&2; echo 'more' >&2; exit 70`);
  expect(await collectNativeQuota(target,never)).toEqual({failure});
});

it.each([
  ['an unknown word',"echo 'AGY session-refused reason=private-name' >&2; exit 70"],
  ['no reason',"echo 'private account text' >&2; exit 1"],
  ['another account',`printf '%s' '${JSON.stringify({...report,accountId:'google-two'})}'`],
  ['no report',"printf 'private account text'"],
])('gives a general error without the text of the client: %s',async(_name,body)=>{
  launcher(body);
  const error=await collectNativeQuota(target,never).catch((reason:unknown)=>reason);
  expect(String(error)).toBe('Error: The managed host did not confirm Antigravity quota for this account.');
});

it('a cancelled check is not a failure of the account',async()=>{
  const controller=new AbortController();
  launcher("echo 'AGY session-refused reason=client-failed' >&2; exec sleep 20");
  const pending=collectNativeQuota(target,controller.signal);
  setTimeout(()=>controller.abort(new Error('stopped')),50);
  await expect(pending).rejects.toThrow('stopped');
});
