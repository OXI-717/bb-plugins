export class PoolManagementLocked extends Error {
  readonly code = 'pool-management-locked';
  constructor() { super('Pool management is locked for this caller.'); }
}
