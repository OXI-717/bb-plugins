import { describe, expect, it } from 'vitest';
import { projectTier, projectRole, admittedByDrainOnly } from './project-policy.js';
import { accountProjectsSchema } from './contracts.js';
const primary = { role: 'primary' as const };
const reserve = { role: 'reserve' as const };
const projects = { onlySelected: true, rules: [{ projectId: 'project-a', role: 'inherit' as const }] };
describe('project routing', () => {
 it('orders project primary, project reserve, global primary, global reserve', () => {
  expect([projectTier({...primary, projects}, 'project-a'), projectTier({...reserve, projects}, 'project-a'), projectTier(primary, 'project-a'), projectTier(reserve, 'project-a')]).toEqual([1,2,4,5]);
 });
 it('excludes scoped accounts in other or unknown projects', () => {
  expect(projectTier({...primary, projects}, 'project-b')).toBeNull();
  expect(projectTier({...primary, projects}, null)).toBeNull();
 });
 it('overrides default role while retaining access elsewhere', () => {
  const account = {...reserve, projects:{onlySelected:false, rules:[{projectId:'project-a',role:'primary' as const}]}};
  expect(projectRole(account,'project-a')).toBe('primary');
  expect(projectTier(account,'project-a')).toBe(1);
  expect(projectTier(account,'project-b')).toBe(5);
 });
 it('treats empty selection as unrestricted', () => {
  expect(projectTier({...primary, projects:{onlySelected:true,rules:[]}},null)).toBe(4);
 });
 it('keeps manual drain inside its project/general group and never overrides access', () => {
  expect(projectTier({...reserve,projects,drainOnce:true},'project-b')).toBeNull();
  expect(projectTier({...reserve,projects,drainOnce:true},null)).toBeNull();
  expect([projectTier({...reserve,projects,drainOnce:true},'project-a'),projectTier({...primary,projects},'project-a'),projectTier({...reserve,projects},'project-a'),projectTier({...reserve,drainOnce:true},'project-a'),projectTier(primary,'project-a'),projectTier(reserve,'project-a')]).toEqual([0,1,2,3,4,5]);
 });
 it('rejects duplicate project IDs and invalid roles', () => {
  expect(accountProjectsSchema.safeParse({onlySelected:true,rules:[...projects.rules,...projects.rules]}).success).toBe(false);
  expect(accountProjectsSchema.safeParse({onlySelected:false,rules:[{projectId:'a',role:'unknown'}]}).success).toBe(false);
 });
 const armed = { ...reserve, projects, drainOnce: true, drainAllProjects: true };
 it('keeps drain alone inside the allowed projects and behind their assigned accounts', () => {
  expect(projectTier({...primary,projects,drainOnce:true,drainAllProjects:false},'project-b')).toBeNull();
  expect(projectTier({...primary,projects,drainOnce:true},null)).toBeNull();
  const assigned = {...primary,projects:{onlySelected:true,rules:[{projectId:'project-b',role:'inherit' as const}]}};
  expect(projectTier({...primary,drainOnce:true},'project-b')!).toBeGreaterThan(projectTier(assigned,'project-b')!);
 });
 it('admits every project and requests without one above all assigned accounts when both flags are on', () => {
  expect([projectTier(armed,'project-a'),projectTier(armed,'project-b'),projectTier(armed,null)]).toEqual([-1,-1,-1]);
  const assigned = {...primary,projects:{onlySelected:true,rules:[{projectId:'project-b',role:'primary' as const}]}};
  expect(projectTier(armed,'project-b')!).toBeLessThan(projectTier(assigned,'project-b')!);
  expect(projectTier(armed,'project-b')!).toBeLessThan(projectTier({...assigned,drainOnce:true},'project-b')!);
  expect(projectRole(armed,'project-b')).toBe('reserve');
 });
 it('admits nothing from the second flag without the first', () => {
  for (const drainOnce of [false, undefined]) {
   const leftover = {...armed, drainOnce};
   expect(projectTier(leftover,'project-b')).toBeNull();
   expect(projectTier(leftover,null)).toBeNull();
   expect(projectTier(leftover,'project-a')).toBe(2);
   expect(admittedByDrainOnly(leftover,'project-b')).toBe(false);
  }
 });
 it('names the projects that only the temporary flag lets in', () => {
  expect(admittedByDrainOnly(armed,'project-b')).toBe(true);
  expect(admittedByDrainOnly(armed,null)).toBe(true);
  expect(admittedByDrainOnly(armed,'project-a')).toBe(false);
  expect(admittedByDrainOnly({...armed,drainAllProjects:false},'project-b')).toBe(false);
  expect(admittedByDrainOnly({...armed,projects:{onlySelected:false,rules:projects.rules}},'project-b')).toBe(false);
  expect(admittedByDrainOnly({...armed,projects:undefined},'project-b')).toBe(false);
 });
});
