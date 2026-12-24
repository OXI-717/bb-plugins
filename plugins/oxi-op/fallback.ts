import {routeSchema, type Route} from './contract.js';
import {CodedError} from './errors.js';

/** A refusal of emergency access. The texts are constants, so the agent may read them. */
export class FallbackRefusal extends CodedError {}

/**
 * Emergency access to the agent keys of a project by its owner's own 1Password authorisation. The
 * profile only says which vault it is; everything that authorises the read comes from the desktop
 * `default` route of the same project. Nothing of the service account is used.
 */
export function fallbackRoute(routes: Route[], projectId: string, agent: Route) {
    if (agent.authentication !== 'service-account' || agent.requireApproval || !agent.allowAgentCommands)
        throw new FallbackRefusal('fallback-profile-not-allowed', 'Emergency desktop access works only for an agent profile (service account, no approval), such as routine. A desktop profile already asks the owner: use it without this option');
    const defaults = routes.filter(route => route.projectId === projectId && route.profile === 'default');
    const [owner] = defaults;
    if (defaults.length !== 1 || owner.authentication !== 'desktop' || !owner.requireApproval)
        throw new FallbackRefusal('fallback-not-configured', 'Emergency desktop access needs one owner-approved desktop route with the profile default in this same project; nothing was requested');
    // The owner's account can open every vault, a service account only its own. A wrong vault in the
    // agent route must not open the critical vault or the keys of another project.
    if (routes.some(route => route.vaultId === agent.vaultId && (route.projectId !== projectId || route.profile === 'default')))
        throw new FallbackRefusal('fallback-vault-not-allowed', 'The vault of this profile is not the separate automation vault of this project: a default route or another project uses it too. Nothing was requested');
    const {vaultLabel: _, ...authorization} = owner;
    return routeSchema.parse({...authorization, profile: agent.profile, vaultId: agent.vaultId, ...(agent.vaultLabel ? {vaultLabel: agent.vaultLabel} : {}), operations: []});
}
