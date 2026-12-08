# PixelTech Tabby

A maintained fork of [Tabby](https://github.com/Eugeny/tabby), the highly configurable terminal emulator, SSH and serial client for Windows, macOS and Linux, with **config sync to your own self-hosted sync server** and fixes for several Linux issues.

<p align="center">
  <a href="https://github.com/PixelTechGroup/tabby/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/PixelTechGroup/tabby?include_prereleases&style=for-the-badge&logo=github"></a> &nbsp;
  <a href="https://github.com/PixelTechGroup/tabby/blob/master/LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/PixelTechGroup/tabby?style=for-the-badge"></a>
</p>

> **Status:** based on upstream Tabby **v1.0.238**. Releases are versioned `<upstream version>-pixeltech.<n>`, for example `1.0.238-pixeltech.0`. See the [changelog](CHANGELOG.md).

---

# Contents <!-- omit in toc -->

- [How this fork differs from upstream](#how-this-fork-differs-from-upstream)
- [Downloads](#downloads)
- [Self-hosted config sync](#self-hosted-config-sync)
- [SSH agent handling](#ssh-agent-handling)
- [Features inherited from Tabby](#features-inherited-from-tabby)
- [Building and testing](#building-and-testing)
- [Staying in sync with upstream](#staying-in-sync-with-upstream)
- [Credits and license](#credits-and-license)

# How this fork differs from upstream

| Area | Upstream Tabby | PixelTech Tabby |
| --- | --- | --- |
| Config sync | Tabby Web only | Any compatible sync server, including a self-hosted Tabby Sync instance |
| Sync transport | Server URL accepted as entered | **HTTPS enforced**: `http://` URLs are rejected, so the auth token is never sent in the clear |
| SSH agent socket | `SSH_AUTH_SOCK` only | Optional **agent socket path** setting, automatic **1Password → Bitwarden → system** discovery, and a non-signing readiness check |
| Linux input (IBus etc.) | Punctuation keys are deferred to the input method on all Linux desktops, which drops them where no IME commit follows | Deferral applies **only when Fcitx is detected** |
| Analytics | On by default, sent to upstream's Mixpanel | **Removed entirely** |
| Crash reporting | Reports sent to upstream's Sentry account | **Removed entirely** |
| Tests | `test:ssh-term` | adds `test:config-sync`, both run in CI |

Everything else tracks upstream. Upstream is merged regularly, so you also get its fixes and features.

See the [changelog](CHANGELOG.md) for the full list.

# Downloads

* [Latest release](https://github.com/PixelTechGroup/tabby/releases/latest)
* [All releases](https://github.com/PixelTechGroup/tabby/releases)

Only the builds published on this repository's releases page are PixelTech Tabby. Upstream's package repositories, auto-update channel and nightly builds ship upstream Tabby and will not include this fork's changes.

# Self-hosted config sync

Sync your settings, profiles and encrypted vault between machines using a server you control.

1. Open **Settings → Config sync**.
2. Enter your **Sync server URL**, for example `https://sync.example.com`.
3. Paste the **Authentication token** issued by your sync server.
4. Pick the config to use, or create a new one.

Notes:

* The URL **must use HTTPS**. A plain `http://` URL shows an error in the settings and is refused by the request layer.
* The URL is checked when you leave the field, and changing the URL or token re-tests the connection automatically.
* The server must implement the Tabby Web config API. Tabby Web itself still works, as does any compatible server.
* Secrets in your config stay protected by Tabby's encrypted vault, as upstream.

# SSH agent handling

Agent authentication resolves the agent endpoint in this order:

1. **SSH agent socket path**, set in **Settings → SSH** (macOS and Linux). A non-empty value is authoritative: it is used even if it is stale or unreachable, and discovery never falls back to another provider.
2. On Linux and macOS, the **1Password SSH agent**. Linux uses the documented `~/.1password/agent.sock`; the Flatpak and Snap builds do not provide an SSH agent. macOS checks the sandboxed group-container socket and the documented compatibility symlink.
3. The **Bitwarden SSH agent**. Linux checks native `~/.bitwarden-ssh-agent.sock`, then the Flatpak and Snap locations. macOS checks the native and App Store sockets.
4. The `SSH_AUTH_SOCK` environment variable, when it answers a readiness request.

Readiness is verified with the standard, non-signing `SSH_AGENTC_REQUEST_IDENTITIES` request. A valid empty identity list is a working agent and does not cause fallback. Connecting is not enough: a stale socket file with no listener is skipped. A refused or malformed agent response stops discovery instead of trying another provider, because it may reflect an authorization gate. A locked agent may answer with an empty list and still prompt when it signs.

Discovery runs once per SSH session. The selected endpoint is reused for identity-specific authentication, unrestricted agent authentication, and every forwarded channel. If it fails later, that session fails; it does not switch providers. Starting or stopping an agent affects new sessions only.

On Windows, automatic mode checks the shared `\\.\pipe\openssh-ssh-agent` endpoint and can use Pageant only when that pipe is unavailable. The shared pipe does not reveal which product owns it, so it is reported as a system/OpenSSH-compatible endpoint rather than as 1Password or Bitwarden. Explicit Pageant and pipe settings are preserved.

Agent forwarding exposes every identity offered by the selected provider to the remote host, not just the identity used to log in. Enable it only for hosts you trust. Pinning an endpoint is not cryptographic proof of the provider's identity: another process that takes over the same socket or pipe cannot be distinguished by the standard protocol.

Provider-specific settings and a reorderable priority list are not implemented yet; this build uses the fixed order above.

# Features inherited from Tabby

* Integrated SSH and Telnet client and connection manager
* Integrated serial terminal
* Theming and color schemes
* Fully configurable shortcuts and multi-chord shortcuts
* Split panes, tabs on any side of the window, and a dockable "Quake console" window
* Remembers your tabs
* PowerShell (and PS Core), WSL, Git-Bash, Cygwin, MSYS2, Cmder and CMD support
* Direct file transfer from/to SSH sessions via Zmodem
* Full Unicode support including double-width characters
* X11 and port forwarding, automatic jump host management, agent forwarding (incl. Pageant and Windows native OpenSSH Agent), login scripts
* Font ligatures, bracketed paste, multiline paste warnings, optional PuTTY-style RMB paste and copy-on-select
* Integrated encrypted container for SSH secrets and configuration
* Plugin and theme support, installable from the Settings view

Tabby is an alternative to Windows' standard terminal, PuTTY, macOS Terminal.app and iTerm. It is not a new shell and it is not lightweight. If RAM usage matters, consider [Alacritty](https://github.com/alacritty/alacritty).

**Portable mode** (Windows): create a `data` folder next to `Tabby.exe`.

# Building and testing

See [HACKING.md](HACKING.md) for the project layout and build instructions.

```bash
yarn
yarn run build
yarn run start
```

Focused tests run without building the app:

```bash
yarn run test:ssh-term     # Node.js 22.6+
yarn run test:config-sync  # Node.js 22.7+
```

# Staying in sync with upstream

This fork periodically merges [Eugeny/tabby](https://github.com/Eugeny/tabby) `master`. Changes specific to this fork are kept small and isolated, mainly in `tabby-settings` (config sync), `tabby-ssh` (agent handling) and `tabby-terminal` (Linux input), to keep those merges simple.

Issues and pull requests are welcome. For bugs that also reproduce on upstream Tabby, consider reporting them there too.

# Credits and license

PixelTech Tabby is a fork of [Tabby](https://github.com/Eugeny/tabby) by Eugene Pankov and its many [contributors](https://github.com/Eugeny/tabby/graphs/contributors), whose work makes up nearly all of this project. Thank you.

Released under the [MIT License](LICENSE). The original copyright notice is retained as the license requires.
