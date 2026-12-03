import test from 'node:test';
import assert from 'node:assert/strict';
import {parseServers} from '../configuration.ts';
import {classifyRequest} from '../policy.ts';

const row = {serverId:'alpha', projectId:'proj_alpha', label:'Alpha', sshTarget:'peer-alpha', bridgeHostId:'host_bridge'};
const inventory = {projectId: row.projectId, threads:new Set(['thr_alpha']), hosts:new Set(['host_alpha']), environments:new Set(['env_alpha'])};
const scopes = ['list','read','send','stop','spawn','archive'];

test('legacy write toggles never become grants, including mixed old and new configuration', () => {
  for (const raw of ['', JSON.stringify([{...row,allowWrites:true}])]) {
    const [remote] = parseServers(raw, {...row,allowWrites:true});
    assert.deepEqual(remote.permissions, ['list','read']);
    assert.equal(remote.allowAgentReads, false);
  }
  assert.deepEqual(parseServers(JSON.stringify([{...row,allowWrites:true,permissions:['stop']}]), {})[0].permissions, ['stop']);
  for (const permissions of [['send','send'], ['*'], 'send', null]) {
    assert.throws(() => parseServers(JSON.stringify([{...row,permissions}]), {}));
  }
});

test('generic proxy admits only exact reads and never uses an action grant', () => {
  const allows = (method,path,permissions=scopes) => classifyRequest(method,'/api/v1'+path,null,inventory,permissions).ok;
  for (const [method,path] of [
    ['GET','/threads/thr_alpha/permissions'], ['GET','/threads/thr_alpha/interactions'],
    ['GET','/threads/thr_alpha/settings'], ['GET','/hosts/host_alpha/enrollment-command'],
    ['GET','/projects/proj_alpha/credentials'], ['GET','/environments/env_alpha/files/readme.md'],
    ['GET','/threads/thr_alpha%252fsettings'], ['GET','/threads/thr_alpha/timeline/'],
    ['POST','/threads/thr_alpha/send'], ['POST','/threads/thr_alpha/stop'],
    ['POST','/threads/thr_alpha/interactions/approval/resolve'],
    ['POST','/threads'], ['POST','/projects/proj_alpha/default-execution-options'],
    ['DELETE','/threads/thr_alpha']
  ]) assert.equal(allows(method,path), false, method+' '+path);
  assert.equal(allows('GET','/threads?projectId=proj_alpha',['list']),true);
  assert.equal(allows('GET','/threads?projectId=proj_alpha&projectId=proj_other'),false);
  assert.equal(allows('GET','/threads/thr_alpha/timeline?limit=20',['read']),true);
  assert.equal(allows('GET','/threads/thr_alpha/timeline',['list']),false);
  assert.equal(allows('GET','/threads',['read']),false);
});
