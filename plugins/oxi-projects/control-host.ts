import {execFile} from 'node:child_process';
import {realpath} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {z} from 'zod';
import {copy} from './copy';
import type {Reading} from './control-contract';

function output(command:string, args:string[], signal:AbortSignal, report=false):Promise<string> {
  return new Promise((resolve,reject) => {
    execFile(command,args,{signal,timeout:12000,maxBuffer:1024*1024,encoding:'utf8',env:{HOME:process.env.HOME,PATH:process.env.PATH,LANG:process.env.LANG,PYTHONDONTWRITEBYTECODE:'1'}},(error,stdout)=>{
      if(error && !(report && error.code===1 && !error.killed)) reject(Error('Проверка недоступна'));
      else resolve(stdout);
    });
  });
}
const status = z.enum(['ok','warn','error','skipped']);
export async function inspectRules(path:string,signal:AbortSignal):Promise<Reading> {
  if(!isAbsolute(path)) throw Error('Требуется источник проекта');
  const root=await realpath(path);
  const lib=process.env.OXI_CTX_LIB_DIR;
  if(!lib || !isAbsolute(lib)) throw Error('Не настроен oxi-ctx');
  async function check(name:string) {
    return JSON.parse(await output('python3',['-B',join(lib,name),root,'--json'],signal,true));
  }
  const revision=(await output('git',['-C',root,'rev-parse','--verify','HEAD'],signal)).trim();
  const report=z.object({path:z.literal(root),status});
  const budgetSchema=z.object({tokens:z.number().int().nonnegative(),complete:z.boolean(),limits:z.object({total_tokens:z.number().int()})});
  const [lint,audit]=await Promise.all([check('ctx-lint.py'),check('ctx-audit-rules.py')]);
  const [context]=z.object({reports:z.tuple([report.extend({info:z.object({budget:budgetSchema})})])}).parse(lint).reports;
  const [rules]=z.tuple([report]).parse(audit);
  const {tokens,limits,complete}=context.info.budget;
  return {state:complete && context.status==='ok' && rules.status==='ok'?'ok':'attention',
    summary:copy.ru.server.contextSummary(String(tokens),String(limits.total_tokens))+rules.status,revision};
}
