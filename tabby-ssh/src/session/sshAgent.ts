import * as fs from 'fs'
import * as net from 'net'
import * as path from 'path'
import type { AgentConnectionSpec } from 'russh'

export type AgentProvider = 'onepassword'|'bitwarden'|'system'

export type AgentSocketSource = 'configured'|'env'|'onepassword'|'bitwarden'|'platform'

export type AgentPlatform = 'linux'|'darwin'|'windows'|'other'

export type AgentReadinessCategory = 'ready'|'unavailable'|'timeout'|'incompatible'|'ambiguous'

export type AgentDiagnosticCategory = AgentReadinessCategory|'selected'|'unsupported'|'skipped'

export interface AgentProbeOptions {
    /**
     * How long a probe may wait for the endpoint to accept a connection.
     * Connecting to a local agent is immediate, so this only matters for a
     * wedged endpoint.
     */
    connectTimeoutMs?: number
    /**
     * How long a probe may wait for the agent's reply after connecting.
     */
    responseTimeoutMs?: number
    /**
     * Upper bound on the framed reply, so a bogus endpoint cannot make Tabby
     * buffer an unbounded amount of data.
     */
    maxResponseBytes?: number
}

export interface AgentReadinessResult {
    category: AgentReadinessCategory
    identityCount: number|null
    detail: string
}

/**
 * Endpoint liveness/readiness probe. It connects and exchanges the standard
 * non-signing identity request; it never asks the agent to sign anything.
 */
export type AgentReadinessProbe = (
    spec: AgentConnectionSpec,
    options?: AgentProbeOptions,
) => Promise<AgentReadinessResult>

export interface AgentCandidate {
    provider: AgentProvider
    source: AgentSocketSource
    path: string
}

export interface AgentSelection {
    spec: AgentConnectionSpec
    provider: AgentProvider
    source: AgentSocketSource
    endpoint: string|null
    identityCount: number|null
    /**
     * Whether the selected endpoint answered a real SSH agent request. An
     * explicitly configured endpoint is authoritative and may remain
     * unvalidated; the failure then happens during authentication.
     */
    validated: boolean
}

export interface AgentDiagnostic {
    category: AgentDiagnosticCategory
    provider: AgentProvider|null
    source: AgentSocketSource|null
    endpoint: string|null
    detail: string
}

export interface AgentSelectionResult {
    selection: AgentSelection|null
    diagnostics: AgentDiagnostic[]
}

export interface AgentSelectionOptions {
    platform: AgentPlatform
    agentType?: string|null
    agentPath?: string|null
    envPath?: string|null
    homeDir: string
    isPageantRunning?: () => boolean|Promise<boolean>
    probe?: AgentReadinessProbe
    probeOptions?: AgentProbeOptions
}

export const AGENT_SOCKET_PROBE_TIMEOUT_MS = 500
export const AGENT_IDENTITY_RESPONSE_TIMEOUT_MS = 2000
export const AGENT_MAX_IDENTITY_RESPONSE_BYTES = 256 * 1024
export const MAX_AGENT_DIAGNOSTICS = 32

export const WINDOWS_OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

const SSH_AGENT_FAILURE = 5
const SSH_AGENTC_REQUEST_IDENTITIES = 11
const SSH_AGENT_IDENTITIES_ANSWER = 12

const MAX_ENDPOINT_DIAGNOSTIC_LENGTH = 200
const MAX_ERROR_DIAGNOSTIC_LENGTH = 200

/**
 * Expands only a leading `~/` or a bare `~`. Shell expansion is deliberately
 * not performed: an environment variable or glob in a persisted path stays
 * literal and fails visibly instead of being interpreted unexpectedly.
 */
export function expandAgentPath (value: string|null|undefined, homeDir: string): string {
    const trimmed = (value ?? '').trim()
    if (!trimmed) {
        return ''
    }
    if (trimmed === '~') {
        return homeDir
    }
    if (trimmed.startsWith('~/')) {
        return path.join(homeDir, trimmed.slice(2))
    }
    return trimmed
}

/**
 * Documented 1Password agent locations. Linux packages only use the user
 * socket; macOS has a sandboxed group-container socket plus the documented
 * compatibility symlink.
 */
export function getOnePasswordAgentSocketPaths (
    homeDir: string,
    platform: AgentPlatform,
): string[] {
    switch (platform) {
        case 'linux':
            return [path.join(homeDir, '.1password/agent.sock')]
        case 'darwin':
            return [
                path.join(homeDir, 'Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock'),
                path.join(homeDir, '.1password/agent.sock'),
            ]
        default:
            return []
    }
}

/**
 * Documented Bitwarden agent locations. Native packages keep the socket in
 * the home directory, sandboxed packages in their own data directories. The
 * native socket always comes first so a leftover sandboxed socket cannot
 * shadow the current agent.
 */
export function getBitwardenAgentSocketPaths (
    homeDir: string,
    platform: AgentPlatform = 'linux',
): string[] {
    switch (platform) {
        case 'linux':
            return [
                path.join(homeDir, '.bitwarden-ssh-agent.sock'),
                path.join(homeDir, '.var/app/com.bitwarden.desktop/data/.bitwarden-ssh-agent.sock'),
                path.join(homeDir, 'snap/bitwarden/current/.bitwarden-ssh-agent.sock'),
            ]
        case 'darwin':
            return [
                path.join(homeDir, '.bitwarden-ssh-agent.sock'),
                path.join(homeDir, 'Library/Containers/com.bitwarden.desktop/Data/.bitwarden-ssh-agent.sock'),
            ]
        default:
            return []
    }
}

function buildRequestIdentitiesFrame (): Buffer {
    const frame = Buffer.alloc(5)
    frame.writeUInt32BE(1, 0)
    frame.writeUInt8(SSH_AGENTC_REQUEST_IDENTITIES, 4)
    return frame
}

function readUInt32 (buffer: Buffer, offset: number): number|null {
    if (offset + 4 > buffer.length) {
        return null
    }
    return buffer.readUInt32BE(offset)
}

function readString (buffer: Buffer, offset: number): number|null {
    const length = readUInt32(buffer, offset)
    if (length === null || offset + 4 + length > buffer.length) {
        return null
    }
    return length
}

function parseIdentityAnswer (payload: Buffer): AgentReadinessResult {
    const messageType = payload.length > 0 ? payload.readUInt8(0) : null
    if (messageType === null) {
        return { category: 'ambiguous', identityCount: null, detail: 'EMPTY_RESPONSE' }
    }
    if (messageType === SSH_AGENT_FAILURE) {
        // A refusal may be an authorization gate, not proof that the agent is
        // unavailable, so provider discovery must stop rather than bypass it.
        return { category: 'ambiguous', identityCount: null, detail: 'AGENT_FAILURE' }
    }
    if (messageType !== SSH_AGENT_IDENTITIES_ANSWER) {
        return { category: 'incompatible', identityCount: null, detail: 'UNEXPECTED_MESSAGE' }
    }

    const count = readUInt32(payload, 1)
    if (count === null || count > Math.floor((payload.length - 5) / 8)) {
        return { category: 'ambiguous', identityCount: null, detail: 'INVALID_IDENTITY_COUNT' }
    }

    let offset = 5
    for (let i = 0; i < count; i++) {
        const keyLength = readString(payload, offset)
        if (keyLength === null) {
            return { category: 'ambiguous', identityCount: null, detail: 'INVALID_KEY_LENGTH' }
        }
        offset += 4 + keyLength

        const commentLength = readString(payload, offset)
        if (commentLength === null) {
            return { category: 'ambiguous', identityCount: null, detail: 'INVALID_COMMENT_LENGTH' }
        }
        offset += 4 + commentLength
    }

    if (offset !== payload.length) {
        return { category: 'ambiguous', identityCount: null, detail: 'TRAILING_IDENTITY_DATA' }
    }

    return { category: 'ready', identityCount: count, detail: 'IDENTITIES' }
}

function classifyConnectError (code: string|undefined): AgentReadinessResult {
    if (code === 'ETIMEDOUT') {
        return { category: 'timeout', identityCount: null, detail: 'CONNECT_TIMEOUT' }
    }
    return { category: 'unavailable', identityCount: null, detail: code ?? 'CONNECT_ERROR' }
}

/**
 * Connects to a Unix socket or Windows named pipe and verifies the SSH agent
 * protocol with SSH_AGENTC_REQUEST_IDENTITIES. The only bytes ever written are
 * that non-signing request. Timers are cleared and the socket destroyed on
 * every completion path.
 */
export function probeAgentSocket (
    spec: AgentConnectionSpec,
    options: AgentProbeOptions = {},
): Promise<AgentReadinessResult> {
    if (spec.kind === 'pageant') {
        return Promise.resolve({ category: 'incompatible', identityCount: null, detail: 'PAGEANT_NOT_SOCKET' })
    }

    const connectTimeoutMs = options.connectTimeoutMs ?? AGENT_SOCKET_PROBE_TIMEOUT_MS
    const responseTimeoutMs = options.responseTimeoutMs ?? AGENT_IDENTITY_RESPONSE_TIMEOUT_MS
    const maxResponseBytes = options.maxResponseBytes ?? AGENT_MAX_IDENTITY_RESPONSE_BYTES

    return new Promise<AgentReadinessResult>(resolve => {
        const socket = new net.Socket()
        const request = buildRequestIdentitiesFrame()
        let settled = false
        let connected = false
        let received = Buffer.alloc(0)
        let connectTimer: ReturnType<typeof setTimeout>|undefined = undefined
        let responseTimer: ReturnType<typeof setTimeout>|undefined = undefined

        const finish = (result: AgentReadinessResult): void => {
            if (settled) {
                return
            }
            settled = true
            if (connectTimer !== undefined) {
                clearTimeout(connectTimer)
            }
            if (responseTimer !== undefined) {
                clearTimeout(responseTimer)
            }
            socket.removeAllListeners()
            socket.on('error', () => undefined)
            socket.destroy()
            resolve(result)
        }

        const disconnected = (): void => {
            if (received.length === 0) {
                finish({ category: 'unavailable', identityCount: null, detail: 'EOF' })
            } else {
                finish({ category: 'ambiguous', identityCount: null, detail: 'TRUNCATED_RESPONSE' })
            }
        }

        connectTimer = setTimeout(() => {
            finish({ category: 'timeout', identityCount: null, detail: 'CONNECT_TIMEOUT' })
        }, connectTimeoutMs)

        socket.once('connect', () => {
            if (settled) {
                return
            }
            connected = true
            if (connectTimer !== undefined) {
                clearTimeout(connectTimer)
                connectTimer = undefined
            }
            responseTimer = setTimeout(() => {
                finish({ category: 'timeout', identityCount: null, detail: 'RESPONSE_TIMEOUT' })
            }, responseTimeoutMs)

            try {
                socket.write(request)
            } catch {
                finish({ category: 'unavailable', identityCount: null, detail: 'WRITE_ERROR' })
            }
        })

        socket.on('data', (chunk: Buffer) => {
            if (settled) {
                return
            }
            received = Buffer.concat([received, chunk])
            if (received.length > maxResponseBytes + 4) {
                finish({ category: 'incompatible', identityCount: null, detail: 'OVERSIZED_RESPONSE' })
                return
            }
            if (received.length < 4) {
                return
            }

            const frameLength = received.readUInt32BE(0)
            if (frameLength > maxResponseBytes) {
                finish({ category: 'incompatible', identityCount: null, detail: 'OVERSIZED_RESPONSE' })
                return
            }
            if (received.length < 4 + frameLength) {
                return
            }
            if (received.length > 4 + frameLength) {
                finish({ category: 'ambiguous', identityCount: null, detail: 'TRAILING_RESPONSE_DATA' })
                return
            }

            finish(parseIdentityAnswer(received.subarray(4)))
        })

        socket.once('error', error => {
            if (!connected) {
                finish(classifyConnectError((error as { code?: string }).code))
            } else {
                disconnected()
            }
        })
        socket.once('end', disconnected)
        socket.once('close', disconnected)

        try {
            socket.connect(spec.path)
        } catch {
            finish({ category: 'unavailable', identityCount: null, detail: 'CONNECT_ERROR' })
        }
    })
}

async function canonicalEndpoint (endpoint: string): Promise<string> {
    if (endpoint.startsWith('@')) {
        return `abstract:${endpoint}`
    }
    try {
        return await fs.promises.realpath(endpoint)
    } catch {
        return path.resolve(endpoint)
    }
}

async function deduplicateCandidates (candidates: AgentCandidate[]): Promise<AgentCandidate[]> {
    const seen = new Set<string>()
    const result: AgentCandidate[] = []
    for (const candidate of candidates) {
        const key = await canonicalEndpoint(candidate.path)
        if (seen.has(key)) {
            continue
        }
        seen.add(key)
        result.push(candidate)
    }
    return result
}

function boundedEndpoint (endpoint: string|null): string|null {
    if (endpoint === null) {
        return null
    }
    if (endpoint.length <= MAX_ENDPOINT_DIAGNOSTIC_LENGTH) {
        return endpoint
    }
    return `${endpoint.slice(0, MAX_ENDPOINT_DIAGNOSTIC_LENGTH - 3)}...`
}

function boundedErrorText (error: unknown): string {
    const text = error instanceof Error ? error.message : typeof error === 'string' ? error : null
    if (text === null) {
        return 'unknown error'
    }
    const bounded = text.length > MAX_ERROR_DIAGNOSTIC_LENGTH
        ? `${text.slice(0, MAX_ERROR_DIAGNOSTIC_LENGTH - 3)}...`
        : text
    return error instanceof Error ? `${error.name}: ${bounded}` : bounded
}

function addDiagnostic (
    diagnostics: AgentDiagnostic[],
    category: AgentDiagnosticCategory,
    candidate: AgentCandidate|null,
    detail: string,
): void {
    if (diagnostics.length >= MAX_AGENT_DIAGNOSTICS) {
        return
    }
    diagnostics.push({
        category,
        provider: candidate?.provider ?? null,
        source: candidate?.source ?? null,
        endpoint: candidate?.path ? boundedEndpoint(candidate.path) : null,
        detail,
    })
}

function selectable (
    candidate: AgentCandidate,
    identityCount: number|null,
    validated: boolean,
): AgentSelection {
    return {
        spec: { kind: 'unix-socket', path: candidate.path },
        provider: candidate.provider,
        source: candidate.source,
        endpoint: candidate.path,
        identityCount,
        validated,
    }
}

async function runProbe (
    probe: AgentReadinessProbe,
    spec: AgentConnectionSpec,
    options: AgentProbeOptions|undefined,
): Promise<AgentReadinessResult> {
    try {
        return await probe(spec, options)
    } catch {
        return { category: 'unavailable', identityCount: null, detail: 'PROBE_ERROR' }
    }
}

function selectUnixCandidate (
    candidate: AgentCandidate,
    result: AgentReadinessResult,
): AgentSelection {
    return selectable(candidate, result.identityCount, result.category === 'ready')
}

/**
 * Automatic Unix selection. Precedence is 1Password, then Bitwarden, then the
 * ambient SSH_AUTH_SOCK. Only a demonstrably unusable endpoint is skipped;
 * an agent that explicitly refuses the request stops discovery.
 */
async function selectUnixAgent (
    options: AgentSelectionOptions,
    diagnostics: AgentDiagnostic[],
    probe: AgentReadinessProbe,
): Promise<AgentSelectionResult> {
    const configuredPath = expandAgentPath(options.agentPath, options.homeDir)
    if (configuredPath) {
        const candidate: AgentCandidate = { provider: 'system', source: 'configured', path: configuredPath }
        if (configuredPath.startsWith('@')) {
            addDiagnostic(diagnostics, 'unsupported', candidate, 'CONFIGURED_ABSTRACT_UNVALIDATED')
        }
        addDiagnostic(diagnostics, 'selected', candidate, configuredPath.startsWith('@') ? 'UNVALIDATED' : 'CONFIGURED')
        return {
            selection: selectable(candidate, null, false),
            diagnostics,
        }
    }

    const candidates: AgentCandidate[] = [
        ...getOnePasswordAgentSocketPaths(options.homeDir, options.platform)
            .map(endpoint => ({ provider: 'onepassword' as AgentProvider, source: 'onepassword' as AgentSocketSource, path: endpoint })),
        ...getBitwardenAgentSocketPaths(options.homeDir, options.platform)
            .map(endpoint => ({ provider: 'bitwarden' as AgentProvider, source: 'bitwarden' as AgentSocketSource, path: endpoint })),
    ]

    const envPath = expandAgentPath(options.envPath, options.homeDir)
    if (envPath) {
        candidates.push({ provider: 'system', source: 'env', path: envPath })
    }

    let unvalidated: AgentCandidate|null = null
    for (const candidate of await deduplicateCandidates(candidates)) {
        if (candidate.path.startsWith('@')) {
            // Abstract namespace sockets are passed through for compatibility,
            // but the readiness protocol is not attempted or claimed here.
            unvalidated ??= candidate
            addDiagnostic(diagnostics, 'unsupported', candidate, 'ABSTRACT_SOCKET_UNVALIDATED')
            continue
        }

        const result = await runProbe(
            probe,
            { kind: 'unix-socket', path: candidate.path },
            options.probeOptions,
        )

        if (result.category === 'ready') {
            addDiagnostic(diagnostics, 'selected', candidate, result.detail)
            return {
                selection: selectUnixCandidate(candidate, result),
                diagnostics,
            }
        }

        addDiagnostic(diagnostics, result.category, candidate, result.detail)
        if (result.category === 'ambiguous') {
            // Explicit refusal or a malformed agent response. Do not bypass a
            // possible authorization control by trying a different provider.
            return { selection: null, diagnostics }
        }
    }

    if (unvalidated) {
        addDiagnostic(diagnostics, 'selected', unvalidated, 'UNVALIDATED')
        return {
            selection: selectable(unvalidated, null, false),
            diagnostics,
        }
    }

    return { selection: null, diagnostics }
}

async function pageantIsRunning (options: AgentSelectionOptions): Promise<boolean> {
    if (!options.isPageantRunning) {
        return false
    }
    try {
        return await options.isPageantRunning()
    } catch {
        return false
    }
}

/**
 * Windows selection. The shared OpenSSH pipe has no vendor identity, so it is
 * reported as a system endpoint. Explicit Pageant/pipe settings never fall
 * back to another transport.
 */
async function selectWindowsAgent (
    options: AgentSelectionOptions,
    diagnostics: AgentDiagnostic[],
    probe: AgentReadinessProbe,
): Promise<AgentSelectionResult> {
    const agentType = options.agentType ?? 'auto'
    const configuredPipe = expandAgentPath(options.agentPath, options.homeDir) || WINDOWS_OPENSSH_AGENT_PIPE
    const pageant: AgentCandidate = { provider: 'system', source: 'configured', path: '' }

    if (agentType === 'pageant') {
        if (await pageantIsRunning(options)) {
            addDiagnostic(diagnostics, 'selected', pageant, 'PAGEANT')
            return {
                selection: {
                    spec: { kind: 'pageant' },
                    provider: 'system',
                    source: 'configured',
                    endpoint: null,
                    identityCount: null,
                    validated: true,
                },
                diagnostics,
            }
        }
        addDiagnostic(diagnostics, 'unavailable', pageant, 'PAGEANT_NOT_RUNNING')
        return { selection: null, diagnostics }
    }

    if (agentType !== 'auto') {
        const candidate: AgentCandidate = { provider: 'system', source: 'configured', path: configuredPipe }
        addDiagnostic(diagnostics, 'selected', candidate, 'CONFIGURED_PIPE')
        return {
            selection: {
                spec: { kind: 'named-pipe', path: configuredPipe },
                provider: 'system',
                source: 'configured',
                endpoint: configuredPipe,
                identityCount: null,
                validated: false,
            },
            diagnostics,
        }
    }

    const pipeCandidate: AgentCandidate = {
        provider: 'system',
        source: 'platform',
        path: WINDOWS_OPENSSH_AGENT_PIPE,
    }
    const pipeResult = await runProbe(
        probe,
        { kind: 'named-pipe', path: WINDOWS_OPENSSH_AGENT_PIPE },
        options.probeOptions,
    )

    if (pipeResult.category === 'ready') {
        addDiagnostic(diagnostics, 'selected', pipeCandidate, pipeResult.detail)
        return {
            selection: {
                spec: { kind: 'named-pipe', path: WINDOWS_OPENSSH_AGENT_PIPE },
                provider: 'system',
                source: 'platform',
                endpoint: WINDOWS_OPENSSH_AGENT_PIPE,
                identityCount: pipeResult.identityCount,
                validated: true,
            },
            diagnostics,
        }
    }

    addDiagnostic(diagnostics, pipeResult.category, pipeCandidate, pipeResult.detail)
    if (pipeResult.category === 'ambiguous') {
        return { selection: null, diagnostics }
    }

    if (await pageantIsRunning(options)) {
        addDiagnostic(diagnostics, 'selected', pageant, 'PAGEANT')
        return {
            selection: {
                spec: { kind: 'pageant' },
                provider: 'system',
                source: 'platform',
                endpoint: null,
                identityCount: null,
                validated: true,
            },
            diagnostics,
        }
    }

    addDiagnostic(diagnostics, 'unavailable', pageant, 'PAGEANT_NOT_RUNNING')
    return { selection: null, diagnostics }
}

/**
 * Resolves the agent endpoint once, for one SSH session. Discovery is bounded
 * and never persists its result.
 */
export async function selectAgent (options: AgentSelectionOptions): Promise<AgentSelectionResult> {
    const diagnostics: AgentDiagnostic[] = []
    const probe = options.probe ?? probeAgentSocket

    try {
        if (options.platform === 'windows') {
            return await selectWindowsAgent(options, diagnostics, probe)
        }
        return await selectUnixAgent(options, diagnostics, probe)
    } catch {
        diagnostics.push({
            category: 'ambiguous',
            provider: null,
            source: null,
            endpoint: null,
            detail: 'SELECTION_ERROR',
        })
        return { selection: null, diagnostics }
    }
}

/**
 * Describes an agent authentication failure for the session log. Only the
 * endpoint and the public key fingerprint are included - never key material or
 * any other secret.
 */
export function describeAgentAuthFailure (
    agent: { kind: 'unix-socket'|'named-pipe'|'pageant', path?: string },
    error: unknown,
    identityFingerprint?: string,
): string {
    const target = agent.kind === 'pageant' ? 'Pageant' : `agent at ${agent.path ?? '(unknown path)'}`
    const identity = identityFingerprint ? ` with identity ${identityFingerprint}` : ''
    return `Failed to authenticate using ${target}${identity}: ${boundedErrorText(error)}`
}
