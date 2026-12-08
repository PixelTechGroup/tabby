import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createAgentSelectionCache } from '../src/session/agentSession.ts'
import type { AgentSelectionResult } from '../src/session/sshAgent.ts'

function noAgentResult (): AgentSelectionResult {
    return { selection: null, diagnostics: [] }
}

function pinnedResult (endpoint: string): AgentSelectionResult {
    return {
        selection: {
            spec: { kind: 'unix-socket', path: endpoint },
            provider: 'system',
            source: 'env',
            endpoint,
            identityCount: 1,
            validated: true,
        },
        diagnostics: [],
    }
}

describe('SSH agent session pinning', () => {
    it('resolves once even for concurrent first use', async () => {
        let calls = 0
        const cache = createAgentSelectionCache(async () => {
            calls++
            await new Promise(resolve => setTimeout(resolve, 10))
            return pinnedResult('/run/user/1000/ssh.sock')
        })

        const [first, second] = await Promise.all([cache.get(), cache.get()])

        assert.equal(calls, 1)
        assert.equal(first, second)
    })

    it('reuses the selected endpoint after a provider appears or disappears', async () => {
        let calls = 0
        let endpoint = '/run/user/1000/first.sock'
        const cache = createAgentSelectionCache(async () => {
            calls++
            return pinnedResult(endpoint)
        })

        const first = await cache.get()
        endpoint = '/run/user/1000/second.sock'
        const second = await cache.get()

        assert.equal(calls, 1)
        assert.deepEqual(second.selection?.spec, first.selection?.spec)
    })

    it('caches a resolved no-agent result', async () => {
        let calls = 0
        const cache = createAgentSelectionCache(async () => {
            calls++
            return noAgentResult()
        })

        assert.equal(await cache.get(), await cache.get())
        assert.equal(calls, 1)
    })

    it('clears the pin on teardown', async () => {
        let calls = 0
        const cache = createAgentSelectionCache(async () => {
            calls++
            return pinnedResult(`/run/user/1000/agent-${calls}.sock`)
        })

        const first = await cache.get()
        cache.clear()
        const second = await cache.get()

        assert.equal(calls, 2)
        assert.notEqual(second.selection?.endpoint, first.selection?.endpoint)
    })
})
