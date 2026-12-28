import {expect,it} from 'vitest';
import {declaredModel,groupsRecognized,modelGroupOf,reportedGroupOf} from './native-model-groups.js';

it('puts every model into one group, or into none',()=>{
  expect(['claude-example','gpt-example','CLAUDE-example'].map(modelGroupOf)).toEqual(['claude','claude','claude']);
  expect(['gemini-example','gemini-pro-example','gemini'].map(modelGroupOf)).toEqual(['gemini','gemini','gemini']);
  expect([null,undefined,'','default','geminiexample','other-claude-example'].map(modelGroupOf)).toEqual([null,null,null,null,null,null]);
});
it('knows the names of the client, and distrusts a report with any other',()=>{
  expect(['Gemini Models','Claude and GPT models','Claude and GPT Models','Example'].map(reportedGroupOf)).toEqual(['gemini','claude','claude',null]);
  expect(groupsRecognized([{group:'Gemini Models'}])).toBe(true);
  expect(groupsRecognized([{group:'Gemini Models'},{group:'Example'}])).toBe(false);
  expect(groupsRecognized([])).toBe(false);
});
it('reads a declared model only in the form of a model name',()=>{
  expect(declaredModel('claude-example-5.5')).toBe('claude-example-5.5');
  for(const value of [null,'',' claude','claude example','claude/../x','x'.repeat(101)])expect(declaredModel(value)).toBeUndefined();
});
