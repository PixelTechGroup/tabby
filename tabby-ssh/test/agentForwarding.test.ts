import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { connectAgentForwarding } from '../src/session/agentForwarding.ts'
import type {
    AgentForwardingChannel,
    AgentForwardingStream,
    AgentObserver,
    AgentSubscription,
} from '../src/session/agentForwarding.ts'

class FakeObservable<T> {
    private observers: AgentObserver<T>[] = []

    subscribe (observer: AgentObserver<T>): AgentSubscription {
        this.observers.push(observer)
        return {
            unsubscribe: () => {
                this.observers = this.observers.filter(candidate => candidate !== observer)
            },
        }
    }

    emit (value: T): void {
        for (const observer of [...this.observers]) {
            observer.next?.(value)
        }
    }

    fail (error: Error): void {
        for (const observer of [...this.observers]) {
            observer.error?.(error)
        }
    }

    complete (): void {
        for (const observer of [...this.observers]) {
            observer.complete?.()
        }
    }

    get observerCount (): number {
        return this.observers.length
    }
}

class FakeStream implements AgentForwardingStream {
    data$ = new FakeObservable<Uint8Array>()
    written: Uint8Array[] = []
    closeCalls = 0
    writeError: Error|undefined = undefined
    closeError: Error|undefined = undefined

    async write (data: Uint8Array): Promise<void> {
        this.written.push(data)
        if (this.writeError) {
            throw this.writeError
        }
    }

    async close (): Promise<void> {
        this.closeCalls++
        if (this.closeError) {
            throw this.closeError
        }
    }
}

class FakeChannel extends FakeStream implements AgentForwardingChannel {
    closed$ = new FakeObservable<void>()
}

function createLogger (): { warnings: string[], logger: { warn (message: string): void } } {
    const warnings: string[] = []
    return {
        warnings,
        logger: {
            warn: (message: string) => warnings.push(message),
        },
    }
}

async function flush (): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 0))
}

const CHANNEL_TO_AGENT = Uint8Array.from([1, 2, 3])
const AGENT_TO_CHANNEL = Uint8Array.from([4, 5, 6])

describe('SSH agent forwarding bridge', () => {
    it('bridges data in both directions and closes both sides on stream completion', async () => {
        const agent = new FakeStream()
        const channel = new FakeChannel()
        const { warnings, logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)

        channel.data$.emit(CHANNEL_TO_AGENT)
        agent.data$.emit(AGENT_TO_CHANNEL)
        await flush()

        assert.deepEqual(agent.written, [CHANNEL_TO_AGENT])
        assert.deepEqual(channel.written, [AGENT_TO_CHANNEL])
        assert.equal(agent.closeCalls, 0)

        agent.data$.complete()
        await flush()

        assert.equal(agent.closeCalls, 1)
        assert.equal(channel.closeCalls, 1)
        assert.deepEqual(warnings, [])
    })

    it('closes the channel when the agent connection fails', async () => {
        const channel = new FakeChannel()
        const { warnings, logger } = createLogger()

        await connectAgentForwarding(async () => {
            throw new Error('ECONNREFUSED')
        }, channel, logger)

        assert.equal(channel.closeCalls, 1)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /ECONNREFUSED/)
    })

    it('closes the agent when the forwarding channel closes', async () => {
        const agent = new FakeStream()
        const channel = new FakeChannel()
        const { logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)

        channel.closed$.emit()
        await flush()

        assert.equal(agent.closeCalls, 1)
        assert.equal(channel.closeCalls, 1)
    })

    it('closes both sides and reports an agent write failure', async () => {
        const agent = new FakeStream()
        agent.writeError = new Error('EPIPE')
        const channel = new FakeChannel()
        const { warnings, logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)

        channel.data$.emit(CHANNEL_TO_AGENT)
        await flush()

        assert.equal(agent.closeCalls, 1)
        assert.equal(channel.closeCalls, 1)
        assert.match(warnings[0], /EPIPE/)
    })

    it('closes both sides and reports a channel write failure', async () => {
        const agent = new FakeStream()
        const channel = new FakeChannel()
        channel.writeError = new Error('channel closed')
        const { warnings, logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)

        agent.data$.emit(AGENT_TO_CHANNEL)
        await flush()

        assert.equal(agent.closeCalls, 1)
        assert.equal(channel.closeCalls, 1)
        assert.match(warnings[0], /channel closed/)
    })

    it('closes only once when both sides report closing', async () => {
        const agent = new FakeStream()
        const channel = new FakeChannel()
        const { logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)

        channel.closed$.emit()
        agent.data$.complete()
        channel.closed$.emit()
        await flush()

        assert.equal(agent.closeCalls, 1)
        assert.equal(channel.closeCalls, 1)
    })

    it('unsubscribes listeners on cleanup', async () => {
        const agent = new FakeStream()
        const channel = new FakeChannel()
        const { logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)
        assert.equal(channel.data$.observerCount, 1)
        assert.equal(agent.data$.observerCount, 1)
        assert.equal(channel.closed$.observerCount, 1)

        channel.closed$.emit()
        await flush()

        assert.equal(channel.data$.observerCount, 0)
        assert.equal(agent.data$.observerCount, 0)
        assert.equal(channel.closed$.observerCount, 0)
    })

    it('ignores errors from an already destructed agent during cleanup', async () => {
        const agent = new FakeStream()
        agent.closeError = new Error('already destructed')
        const channel = new FakeChannel()
        const { logger } = createLogger()

        await connectAgentForwarding(async () => agent, channel, logger)

        channel.closed$.emit()
        await flush()

        assert.equal(agent.closeCalls, 1)
        assert.equal(channel.closeCalls, 1)
    })
})
