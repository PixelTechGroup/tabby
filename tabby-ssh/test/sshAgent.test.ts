import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import {
    AGENT_MAX_IDENTITY_RESPONSE_BYTES,
    AGENT_SOCKET_PROBE_TIMEOUT_MS,
    describeAgentAuthFailure,
    expandAgentPath,
    getBitwardenAgentSocketPaths,
    getOnePasswordAgentSocketPaths,
    probeAgentSocket,
    selectAgent,
} from '../src/session/sshAgent.ts'
import type {
    AgentReadinessProbe,
    AgentReadinessResult,
    AgentSelectionOptions,
} from '../src/session/sshAgent.ts'

const HOME = '/home/tester'
const ONEPASSWORD_SOCKET = '/home/tester/.1password/agent.sock'
const MAC_ONEPASSWORD_SOCKET = '/home/tester/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'
const NATIVE_BITWARDEN_SOCKET = '/home/tester/.bitwarden-ssh-agent.sock'
const FLATPAK_BITWARDEN_SOCKET = '/home/tester/.var/app/com.bitwarden.desktop/data/.bitwarden-ssh-agent.sock'
const SNAP_BITWARDEN_SOCKET = '/home/tester/snap/bitwarden/current/.bitwarden-ssh-agent.sock'
const MAC_APP_STORE_BITWARDEN_SOCKET =
    '/home/tester/Library/Containers/com.bitwarden.desktop/Data/.bitwarden-ssh-agent.sock'
const ENV_SOCKET = '/run/user/1000/keyring/ssh'
const WINDOWS_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

const linuxOnly = process.platform === 'linux' ? {} : { skip: 'requires Linux Unix sockets' }

function ready (identityCount = 1): AgentReadinessResult {
    return { category: 'ready', identityCount, detail: 'IDENTITIES' }
}

function unavailable (detail = 'ENOENT'): AgentReadinessResult {
    return { category: 'unavailable', identityCount: null, detail }
}

function ambiguous (detail = 'AGENT_FAILURE'): AgentReadinessResult {
    return { category: 'ambiguous', identityCount: null, detail }
}

function incompatible (detail = 'UNEXPECTED_MESSAGE'): AgentReadinessResult {
    return { category: 'incompatible', identityCount: null, detail }
}

function timeout (detail = 'RESPONSE_TIMEOUT'): AgentReadinessResult {
    return { category: 'timeout', identityCount: null, detail }
}

function options (overrides: Partial<AgentSelectionOptions> = {}): AgentSelectionOptions {
    return {
        platform: 'linux',
        agentPath: null,
        envPath: null,
        homeDir: HOME,
        ...overrides,
    }
}

function recordingProbe (
    handler: (endpoint: string) => AgentReadinessResult,
): { probe: AgentReadinessProbe, probed: string[] } {
    const probed: string[] = []
    return {
        probed,
        probe: async spec => {
            const endpoint = spec.kind === 'pageant' ? 'pageant' : spec.path
            probed.push(endpoint)
            return handler(endpoint)
        },
    }
}

function makeTempDir (): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-agent-'))
}

interface AgentTestServer {
    server: net.Server
    sockets: Set<net.Socket>
    received: Buffer[]
}

async function listenOn (
    socketPath: string,
    onData?: (socket: net.Socket, chunk: Buffer, server: AgentTestServer) => void,
): Promise<AgentTestServer> {
    const sockets = new Set<net.Socket>()
    const received: Buffer[] = []
    const state = { server: undefined as unknown as AgentTestServer, sockets, received }
    const server = net.createServer(socket => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        let handled = false
        let buffered = Buffer.alloc(0)
        socket.on('data', chunk => {
            received.push(chunk)
            if (handled) {
                return
            }
            buffered = Buffer.concat([buffered, chunk])
            if (buffered.length < 5) {
                return
            }
            handled = true
            onData?.(socket, buffered, state.server)
        })
    })
    state.server = { server, sockets, received }
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => resolve())
    })
    return state.server
}

async function closeServer (agentServer: AgentTestServer): Promise<void> {
    for (const socket of agentServer.sockets) {
        socket.destroy()
    }
    await new Promise<void>(resolve => agentServer.server.close(() => resolve()))
}

function frame (payload: Buffer): Buffer {
    const header = Buffer.alloc(4)
    header.writeUInt32BE(payload.length, 0)
    return Buffer.concat([header, payload])
}

function stringField (value: Buffer): Buffer {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(value.length, 0)
    return Buffer.concat([length, value])
}

function identitiesAnswer (identities: { key: Buffer, comment: string }[] = []): Buffer {
    const parts: Buffer[] = [Buffer.from([12])]
    const count = Buffer.alloc(4)
    count.writeUInt32BE(identities.length, 0)
    parts.push(count)
    for (const identity of identities) {
        parts.push(stringField(identity.key))
        parts.push(stringField(Buffer.from(identity.comment)))
    }
    return frame(Buffer.concat(parts))
}

const IDENTITIES_REQUEST = Buffer.from([0, 0, 0, 1, 11])

async function makeStaleSocket (socketPath: string): Promise<void> {
    const boundPath = `${socketPath}.bound`
    const agentServer = await listenOn(boundPath)
    try {
        // Keep the socket file after closing the listener, which is the state a
        // crashed or uninstalled agent leaves behind.
        fs.renameSync(boundPath, socketPath)
    } finally {
        await closeServer(agentServer)
    }
}

describe('agent endpoint paths', () => {
    it('expands only a leading home path and never executes shell expansion', () => {
        assert.equal(expandAgentPath('  ~/.1password/agent.sock  ', HOME), ONEPASSWORD_SOCKET)
        assert.equal(expandAgentPath('~', HOME), HOME)
        assert.equal(expandAgentPath('$HOME/agent.sock', HOME), '$HOME/agent.sock')
        assert.equal(expandAgentPath('~user/agent.sock', HOME), '~user/agent.sock')
        assert.equal(expandAgentPath('   ', HOME), '')
        assert.equal(expandAgentPath(null, HOME), '')
    })

    it('uses the documented 1Password socket on Linux', () => {
        assert.deepEqual(getOnePasswordAgentSocketPaths(HOME, 'linux'), [ONEPASSWORD_SOCKET])
    })

    it('lists the macOS 1Password group container before the compatibility symlink', () => {
        assert.deepEqual(getOnePasswordAgentSocketPaths(HOME, 'darwin'), [
            MAC_ONEPASSWORD_SOCKET,
            ONEPASSWORD_SOCKET,
        ])
    })

    it('does not invent sandboxed 1Password sockets on Linux', () => {
        const paths = getOnePasswordAgentSocketPaths(HOME, 'linux')
        assert.ok(paths.every(endpoint => !endpoint.includes('.var/app')))
        assert.ok(paths.every(endpoint => !endpoint.includes('snap')))
    })

    it('checks the native Bitwarden socket before the sandboxed package sockets', () => {
        assert.deepEqual(getBitwardenAgentSocketPaths(HOME), [
            NATIVE_BITWARDEN_SOCKET,
            FLATPAK_BITWARDEN_SOCKET,
            SNAP_BITWARDEN_SOCKET,
        ])
    })

    it('lists native and App Store Bitwarden sockets on macOS', () => {
        assert.deepEqual(getBitwardenAgentSocketPaths(HOME, 'darwin'), [
            NATIVE_BITWARDEN_SOCKET,
            MAC_APP_STORE_BITWARDEN_SOCKET,
        ])
    })
})

describe('SSH agent selection', () => {
    it('uses an explicitly configured path without probing anything', async () => {
        const { probe, probed } = recordingProbe(() => ready())
        const result = await selectAgent(options({ agentPath: '/custom/agent.sock', envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.source, 'configured')
        assert.deepEqual(result.selection?.spec, { kind: 'unix-socket', path: '/custom/agent.sock' })
        assert.equal(result.selection?.validated, false)
        assert.deepEqual(probed, [])
    })

    it('expands a home-relative explicitly configured path', async () => {
        const { probe } = recordingProbe(() => ready())
        const result = await selectAgent(options({ agentPath: ' ~/.custom.sock ' }))

        assert.deepEqual(result.selection?.spec, { kind: 'unix-socket', path: `${HOME}/.custom.sock` })
    })

    it('prefers 1Password over Bitwarden and the environment socket', async () => {
        const { probe, probed } = recordingProbe(() => ready())
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.provider, 'onepassword')
        assert.equal(result.selection?.source, 'onepassword')
        assert.equal(result.selection?.identityCount, 1)
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET])
    })

    it('falls back to Bitwarden when 1Password is unavailable', async () => {
        const { probe, probed } = recordingProbe(endpoint => {
            return endpoint === ONEPASSWORD_SOCKET ? unavailable() : ready()
        })
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.provider, 'bitwarden')
        assert.equal(result.selection?.endpoint, NATIVE_BITWARDEN_SOCKET)
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET, NATIVE_BITWARDEN_SOCKET])
    })

    it('falls back to a live environment socket when no product agent answers', async () => {
        const { probe } = recordingProbe(endpoint => {
            return endpoint === ENV_SOCKET ? ready(3) : unavailable()
        })
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.provider, 'system')
        assert.equal(result.selection?.source, 'env')
        assert.equal(result.selection?.identityCount, 3)
    })

    it('treats a valid empty identity list as a functional agent', async () => {
        const { probe, probed } = recordingProbe(endpoint => {
            return endpoint === ONEPASSWORD_SOCKET ? ready(0) : ready()
        })
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.provider, 'onepassword')
        assert.equal(result.selection?.identityCount, 0)
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET])
    })

    it('stops discovery when a provider explicitly refuses the request', async () => {
        const { probe, probed } = recordingProbe(endpoint => {
            return endpoint === ONEPASSWORD_SOCKET ? ambiguous() : ready()
        })
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection, null)
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET])
        assert.ok(result.diagnostics.some(diagnostic => diagnostic.category === 'ambiguous'))
    })

    it('continues after a nonresponsive provider', async () => {
        const { probe, probed } = recordingProbe(endpoint => {
            return endpoint === ONEPASSWORD_SOCKET ? timeout() : ready()
        })
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.provider, 'bitwarden')
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET, NATIVE_BITWARDEN_SOCKET])
    })

    it('continues after a demonstrably incompatible endpoint', async () => {
        const { probe, probed } = recordingProbe(endpoint => {
            return endpoint === ONEPASSWORD_SOCKET ? incompatible() : ready()
        })
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.provider, 'bitwarden')
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET, NATIVE_BITWARDEN_SOCKET])
    })

    it('does not select a failed environment endpoint', async () => {
        const { probe } = recordingProbe(() => unavailable())
        const result = await selectAgent(options({ envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection, null)
        assert.ok(result.diagnostics.some(diagnostic => {
            return diagnostic.category === 'unavailable' && diagnostic.source === 'env'
        }))
    })

    it('returns null when there is no agent at all', async () => {
        const { probe } = recordingProbe(() => unavailable())
        const result = await selectAgent(options({ probe }))

        assert.equal(result.selection, null)
    })

    it('deduplicates symlink aliases while preserving precedence', async () => {
        const dir = makeTempDir()
        try {
            const homeDir = path.join(dir, 'home')
            const bitwardenPath = path.join(homeDir, '.bitwarden-ssh-agent.sock')
            const onePasswordDir = path.join(homeDir, '.1password')
            fs.mkdirSync(onePasswordDir, { recursive: true })
            fs.writeFileSync(bitwardenPath, '')
            const onePasswordPath = path.join(onePasswordDir, 'agent.sock')
            fs.symlinkSync(path.relative(onePasswordDir, bitwardenPath), onePasswordPath)

            const { probe, probed } = recordingProbe(() => ready())
            const result = await selectAgent(options({ homeDir, probe }))

            assert.equal(result.selection?.provider, 'onepassword')
            assert.deepEqual(probed, [onePasswordPath])
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('passes an abstract environment socket through without claiming readiness', async () => {
        const { probe, probed } = recordingProbe(() => unavailable())
        const result = await selectAgent(options({ envPath: '@tabby-review-missing-agent', probe }))

        assert.deepEqual(result.selection?.spec, { kind: 'unix-socket', path: '@tabby-review-missing-agent' })
        assert.equal(result.selection?.validated, false)
        assert.deepEqual(probed, [ONEPASSWORD_SOCKET, NATIVE_BITWARDEN_SOCKET, FLATPAK_BITWARDEN_SOCKET, SNAP_BITWARDEN_SOCKET])
    })

    it('does not auto-detect product agents on unsupported Unix platforms', async () => {
        const { probe, probed } = recordingProbe(endpoint => {
            return endpoint === ENV_SOCKET ? ready() : ready()
        })
        const result = await selectAgent(options({ platform: 'other', envPath: ENV_SOCKET, probe }))

        assert.equal(result.selection?.source, 'env')
        assert.deepEqual(probed, [ENV_SOCKET])
    })
})

describe('Windows SSH agent selection', () => {
    it('uses the shared OpenSSH pipe in automatic mode', async () => {
        const { probe, probed } = recordingProbe(() => ready(2))
        const result = await selectAgent(options({ platform: 'windows', agentType: 'auto', probe }))

        assert.deepEqual(result.selection?.spec, { kind: 'named-pipe', path: WINDOWS_PIPE })
        assert.equal(result.selection?.source, 'platform')
        assert.equal(result.selection?.validated, true)
        assert.deepEqual(probed, [WINDOWS_PIPE])
    })

    it('considers Pageant only when the shared pipe is unavailable', async () => {
        const { probe } = recordingProbe(() => unavailable('ENOENT'))
        const result = await selectAgent(options({
            platform: 'windows',
            agentType: 'auto',
            probe,
            isPageantRunning: () => true,
        }))

        assert.deepEqual(result.selection?.spec, { kind: 'pageant' })
    })

    it('does not fall back to Pageant after an explicit agent refusal on the pipe', async () => {
        const { probe } = recordingProbe(() => ambiguous())
        let pageantChecked = false
        const result = await selectAgent(options({
            platform: 'windows',
            agentType: 'auto',
            probe,
            isPageantRunning: () => {
                pageantChecked = true
                return true
            },
        }))

        assert.equal(result.selection, null)
        assert.equal(pageantChecked, false)
    })

    it('does not select Pageant when it is not running', async () => {
        const { probe } = recordingProbe(() => unavailable())
        const result = await selectAgent(options({
            platform: 'windows',
            agentType: 'pageant',
            probe,
            isPageantRunning: () => false,
        }))

        assert.equal(result.selection, null)
    })

    it('honors an explicit Pageant setting without touching the pipe', async () => {
        const { probe, probed } = recordingProbe(() => unavailable())
        const result = await selectAgent(options({
            platform: 'windows',
            agentType: 'pageant',
            probe,
            isPageantRunning: () => true,
        }))

        assert.deepEqual(result.selection?.spec, { kind: 'pageant' })
        assert.deepEqual(probed, [])
    })

    it('honors an explicit named pipe path without probing it', async () => {
        const { probe, probed } = recordingProbe(() => unavailable())
        const result = await selectAgent(options({
            platform: 'windows',
            agentType: 'pipe',
            agentPath: '\\\\.\\pipe\\custom-agent',
            probe,
        }))

        assert.deepEqual(result.selection?.spec, { kind: 'named-pipe', path: '\\\\.\\pipe\\custom-agent' })
        assert.deepEqual(probed, [])
    })
})

describe('SSH agent readiness protocol', { timeout: 15_000 }, () => {
    it('accepts a valid identity answer and never sends a signing request', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath, (socket) => {
                socket.write(identitiesAnswer([{ key: Buffer.from([1, 2, 3]), comment: 'a-key' }]))
            })
            try {
                const result = await probeAgentSocket({ kind: 'unix-socket', path: socketPath })

                assert.deepEqual(result, ready(1))
                const sent = Buffer.concat(agentServer.received)
                assert.deepEqual(sent, IDENTITIES_REQUEST)

                await new Promise(resolve => setTimeout(resolve, 50))
                assert.deepEqual(Buffer.concat(agentServer.received), IDENTITIES_REQUEST)
                assert.equal(agentServer.sockets.size, 0)
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('accepts a valid empty identity list', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath, socket => socket.write(identitiesAnswer()))
            try {
                assert.deepEqual(await probeAgentSocket({ kind: 'unix-socket', path: socketPath }), ready(0))
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('bounds the wait for an agent that never answers', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath)
            try {
                const result = await probeAgentSocket(
                    { kind: 'unix-socket', path: socketPath },
                    { responseTimeoutMs: 60 },
                )

                assert.deepEqual(result, timeout())
                await new Promise(resolve => setTimeout(resolve, 50))
                assert.equal(agentServer.sockets.size, 0)
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('treats a partial framed response followed by EOF as ambiguous', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath, socket => {
                const header = Buffer.alloc(4)
                header.writeUInt32BE(20, 0)
                socket.write(Buffer.concat([header, Buffer.from([12, 0, 0])]))
                socket.end()
            })
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    ambiguous('TRUNCATED_RESPONSE'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('treats an EOF before any response as unavailable', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath, socket => socket.end())
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    unavailable('EOF'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('treats an inaccessible endpoint as unavailable', linuxOnly, async t => {
        if (process.getuid?.() === 0) {
            t.skip('permission checks do not apply to root')
            return
        }

        const dir = makeTempDir()
        try {
            const parent = path.join(dir, 'locked')
            fs.mkdirSync(parent)
            const socketPath = path.join(parent, 'agent.sock')
            const agentServer = await listenOn(socketPath)
            try {
                fs.chmodSync(parent, 0o000)
                assert.equal(
                    (await probeAgentSocket({ kind: 'unix-socket', path: socketPath })).category,
                    'unavailable',
                )
            } finally {
                fs.chmodSync(parent, 0o700)
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rejects an invalid identity count', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const payload = Buffer.concat([Buffer.from([12]), Buffer.from([0, 0, 0, 2]), Buffer.alloc(8)])
            const agentServer = await listenOn(socketPath, socket => socket.write(frame(payload)))
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    ambiguous('INVALID_IDENTITY_COUNT'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rejects an invalid key length', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const payload = Buffer.concat([
                Buffer.from([12]),
                Buffer.from([0, 0, 0, 1]),
                Buffer.from([0xff, 0xff, 0xff, 0xff]),
                Buffer.alloc(4),
            ])
            const agentServer = await listenOn(socketPath, socket => socket.write(frame(payload)))
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    ambiguous('INVALID_KEY_LENGTH'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rejects an oversized frame without buffering it', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const header = Buffer.alloc(4)
            header.writeUInt32BE(AGENT_MAX_IDENTITY_RESPONSE_BYTES + 1, 0)
            const agentServer = await listenOn(socketPath, socket => socket.write(header))
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    incompatible('OVERSIZED_RESPONSE'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rejects a non-agent protocol', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath, socket => socket.write(frame(Buffer.from([99]))))
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    incompatible('UNEXPECTED_MESSAGE'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('treats an explicit agent failure as ambiguous rather than unavailable', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const socketPath = path.join(dir, 'agent.sock')
            const agentServer = await listenOn(socketPath, socket => socket.write(frame(Buffer.from([5]))))
            try {
                assert.deepEqual(
                    await probeAgentSocket({ kind: 'unix-socket', path: socketPath }),
                    ambiguous('AGENT_FAILURE'),
                )
            } finally {
                await closeServer(agentServer)
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rejects missing paths and regular files', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const missingPath = path.join(dir, 'missing.sock')
            const regularPath = path.join(dir, 'not-a-socket')
            fs.writeFileSync(regularPath, '')

            assert.equal((await probeAgentSocket({ kind: 'unix-socket', path: missingPath })).category, 'unavailable')
            assert.equal((await probeAgentSocket({ kind: 'unix-socket', path: regularPath })).category, 'unavailable')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('rejects an existing socket file whose listener is gone', linuxOnly, async () => {
        const dir = makeTempDir()
        try {
            const stalePath = path.join(dir, 'stale.sock')
            await makeStaleSocket(stalePath)

            assert.equal(fs.statSync(stalePath).isSocket(), true)
            assert.equal((await probeAgentSocket({ kind: 'unix-socket', path: stalePath })).category, 'unavailable')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('bounds the connect wait for a wedged endpoint', async t => {
        assert.ok(AGENT_SOCKET_PROBE_TIMEOUT_MS > 0)
        assert.ok(AGENT_SOCKET_PROBE_TIMEOUT_MS <= 2000)

        const captured: { socket?: net.Socket } = {}
        t.mock.method(net.Socket.prototype, 'connect', function (this: net.Socket) {
            captured.socket = this
            return this
        })

        const result = await probeAgentSocket(
            { kind: 'unix-socket', path: '/tmp/never-connects.sock' },
            { connectTimeoutMs: 25 },
        )

        assert.deepEqual(result, timeout('CONNECT_TIMEOUT'))
        assert.ok(captured.socket)
        assert.equal(captured.socket.destroyed, true)
    })
})

describe('Agent authentication failure reporting', () => {
    it('names the Unix socket, the identity and the underlying error', () => {
        const message = describeAgentAuthFailure(
            { kind: 'unix-socket', path: ONEPASSWORD_SOCKET },
            new Error('IO(Os { code: 111, kind: ConnectionRefused })'),
            'SHA256:abc123',
        )

        assert.equal(
            message,
            `Failed to authenticate using agent at ${ONEPASSWORD_SOCKET} with identity SHA256:abc123: ` +
            'Error: IO(Os { code: 111, kind: ConnectionRefused })',
        )
    })

    it('names a named pipe without inventing an identity', () => {
        const message = describeAgentAuthFailure(
            { kind: 'named-pipe', path: WINDOWS_PIPE },
            new Error('EPIPE'),
        )

        assert.equal(message, `Failed to authenticate using agent at ${WINDOWS_PIPE}: Error: EPIPE`)
    })

    it('describes Pageant without a socket path', () => {
        const message = describeAgentAuthFailure({ kind: 'pageant' }, new Error('Pageant not running'))

        assert.equal(message, 'Failed to authenticate using Pageant: Error: Pageant not running')
    })
})
