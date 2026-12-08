export interface AgentSubscription {
    unsubscribe: () => void
}

export interface AgentObserver<T> {
    next?: (value: T) => void
    error?: (error: unknown) => void
    complete?: () => void
}

export interface AgentObservable<T> {
    subscribe: (observer: AgentObserver<T>) => AgentSubscription
}

export interface AgentForwardingStream {
    data$: AgentObservable<Uint8Array>
    write: (data: Uint8Array) => Promise<void>|void
    close: () => Promise<void>|void
}

export interface AgentForwardingChannel extends AgentForwardingStream {
    closed$: AgentObservable<void>
}

export interface AgentForwardingLogger {
    warn: (message: string) => void
}

const MAX_ERROR_TEXT_LENGTH = 200

function errorText (error: unknown): string {
    const text = error instanceof Error ? error.message : String(error)
    if (text.length <= MAX_ERROR_TEXT_LENGTH) {
        return text
    }
    return `${text.slice(0, MAX_ERROR_TEXT_LENGTH - 3)}...`
}

async function safeClose (target: { close: () => Promise<void>|void }): Promise<void> {
    try {
        await target.close()
    } catch {
        // The stream may already have been destructed by EOF; closing twice is
        // not an error worth surfacing to the user.
    }
}

async function connectAgentStream (
    connect: () => Promise<AgentForwardingStream>,
    logger: AgentForwardingLogger,
): Promise<AgentForwardingStream|null> {
    try {
        return await connect()
    } catch (error) {
        logger.warn(`Could not connect to the SSH agent for forwarding: ${errorText(error)}`)
        return null
    }
}

/**
 * Bridges a raw SSH agent forward channel to the selected agent stream.
 * Failures close both sides and release every listener; they never switch to a
 * different provider because the session's agent selection is pinned.
 */
export async function connectAgentForwarding (
    connect: () => Promise<AgentForwardingStream>,
    channel: AgentForwardingChannel,
    logger: AgentForwardingLogger,
): Promise<void> {
    const agent = await connectAgentStream(connect, logger)
    if (!agent) {
        await safeClose(channel)
        return
    }

    let closed = false
    const subscriptions: AgentSubscription[] = []

    const cleanup = async (): Promise<void> => {
        if (closed) {
            return
        }
        closed = true
        for (const subscription of subscriptions) {
            try {
                subscription.unsubscribe()
            } catch {
                // Ignore unsubscription failures from an already closed source.
            }
        }
        await safeClose(agent)
        await safeClose(channel)
    }

    const fail = (message: string, error: unknown): void => {
        logger.warn(`${message}: ${errorText(error)}`)
        void cleanup()
    }

    const write = (
        target: { write: (data: Uint8Array) => Promise<void>|void },
        data: Uint8Array,
        message: string,
    ): void => {
        if (closed) {
            return
        }
        try {
            Promise.resolve(target.write(data)).catch(error => fail(message, error))
        } catch (error) {
            fail(message, error)
        }
    }

    subscriptions.push(channel.data$.subscribe({
        next: data => write(agent, data, 'Agent forward write failed'),
        error: error => fail('Agent forward channel read failed', error),
    }))
    subscriptions.push(agent.data$.subscribe({
        next: data => write(channel, data, 'Agent forward channel write failed'),
        error: error => fail('Agent forward stream read failed', error),
        complete: () => {
            void cleanup()
        },
    }))
    subscriptions.push(channel.closed$.subscribe({
        next: () => {
            void cleanup()
        },
        error: error => fail('Agent forward channel close failed', error),
    }))
}
