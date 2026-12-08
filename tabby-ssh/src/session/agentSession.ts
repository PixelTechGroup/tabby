import type { AgentSelectionResult } from './sshAgent'

export interface AgentSelectionCache {
    /** Resolves the first time, then returns the pinned result for this session. */
    get: () => Promise<AgentSelectionResult>
    /** Clears the pinned result on session teardown. */
    clear: () => void
}

/**
 * Pins one agent selection for the lifetime of an SSH session. A resolved
 * "no agent" result is cached too, so later forwarding channels cannot silently
 * pick a provider that appeared after authentication started.
 */
export function createAgentSelectionCache (
    resolveSelection: () => Promise<AgentSelectionResult>,
): AgentSelectionCache {
    let result: AgentSelectionResult|undefined = undefined
    let pending: Promise<AgentSelectionResult>|undefined = undefined

    return {
        get: (): Promise<AgentSelectionResult> => {
            if (result !== undefined) {
                return Promise.resolve(result)
            }
            if (pending === undefined) {
                pending = resolveSelection().then(resolved => {
                    result = resolved
                    return resolved
                })
            }
            return pending
        },
        clear: (): void => {
            result = undefined
            pending = undefined
        },
    }
}
