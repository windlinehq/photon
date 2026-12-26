# Windline Photon

Connect a [Photon Beta project](https://photon.codes/docs/beta/get-started/introduction) to Windline. Each incoming chat can continue an existing Agent session or start a new one. The session owner governs execution. The plugin owns the bindings, replay cursor and outbound delivery queue.

The plugin uses `@photon-ai/api` with API date `2026-07-01`. It opens an outbound [Socket.IO event stream](https://photon.codes/docs/beta/get-started/receive-messages). It needs no public webhook or listening port. Each installation handles one Photon project.

## Install

Use Bun, Windline Core, Windline Agent with sender principal support (introduced in SDK 0.5.0), and an inference provider. Photon itself is pinned to `@windline/sdk` 0.6.0. Install Windline Context for sender and timestamp decorations. Configure a working project or Agent default model first.

From the plugin checkout, install a snapshot into your Windline home.

```sh
windline plugin install --local "$PWD" --copy
windline plugin list
```

The listener starts disabled. [Create a Photon project and API key](https://photon.codes/docs/beta/get-started/project) with `project:read` and `project:write`. Connect a messaging channel in Photon and send it a test message from your device. Open a terminal and run setup.

```sh
windline plugin photon setup
```

Setup accepts an API key through a masked prompt when a writable Windline secret backend is available. It saves a new plugin-scoped secret and writes its reference to TOML. You can also supply an existing `secret:ID:PROVIDER` reference or set `PHOTON_API_KEY` in the environment of both the CLI and the runtime. Setup also recognizes `PHOTON_PROJECT_ID`. With a bound service account, grant `config.plugins.windline-photon.read` and `config.plugins.windline-photon.write` to run setup. Grant `secret.plugin.windline-photon.write` for masked storage and `secret.plugin.windline-photon.read` to use a Photon-scoped secret.

Local Secrets defaults to plaintext SQLite. Run `windline plugin localsecret status` to check its active backend.

Save credentials first if you need to look up IDs. Use the commands below, then run setup again to add routes.

```sh
windline plugin photon recent
windline plugin photon bindings
windline plugin agent project list --json
windline plugin agent session list --json
```

Run `windline plugin photon --help` for CLI usage or `windline plugin photon`
with no arguments on a TTY for an interactive menu. Setup requires a terminal.
If Core has disabled the plugin, run `windline plugin enable photon` before
opening the menu. If the runtime is running and the listener was previously
configured with `enabled = true`, run `windline config set windline-photon enabled false`
first to keep the listener off until setup is complete.

Each new route requires a verified sender ID. Choose an exact space for group
chats, subscriptions and existing sessions. The sender-only option matches that
sender in direct spaces that have no exact routes. Setup adds routes alongside
saved routes, keeps the existing Photon project and uses untrusted input for new
routes. Review the route and listener settings before saving. If configuration
changes during setup, run it again. If the secret backend saved a new key before
the config save failed, use the reference printed by setup on the next run.
Follow the displayed principal and permission steps before reloading with
`windline plugin reload photon` or starting the runtime with `windline runtime`.

Both `recent` and `bindings`
accept `--json` and print plain JSON when stdout is redirected. `bindings`
requires `enabled = true` in `[windline-photon]`. CLI invocations skip starting
the Photon event stream and outbound delivery loop so they do not duplicate a
running runtime.

`recent` lists IDs and platform information for the last 20 received messages. Verify the sender through a known conversation before mapping an identity. The IDs in the examples below are placeholders.

## Authorize a sender

Attach the plugin to a limited service account and each verified Photon human ID to the corresponding Windline user. The sender principal uses the stable Photon ID from `recent`. A phone number, email or display name in a message cannot establish identity.

For example, connect an existing user named `alice` to a single existing session. Skip service creation and attachment when the plugin already has a service account. Use that account for the grants below.

```sh
windline user create photon-service
windline principal attach plugin:windline-photon photon-service
windline permission grant photon-service inference.run context.decorators.write
windline principal attach plugin:windline-photon:pho_usr_REPLACE alice
windline permission grant photon-service \
  agent.sessions.SESSION_ID.read agent.sessions.SESSION_ID.write
```

The service and the attached sender must be able to use inference and any permissioned tools. Shared writers also need read and write grants for that session. To let the plugin start sessions, grant `agent.sessions.create` to both the service and the human. The creator owns each new session. Existing sessions keep their owner. Every writer can influence work executed with the owner's permissions.

Agent checks the nested caller stamped by Core and the current attachment. The plugin needs no permission to mint a login for the sender. Unattached and root senders are ignored. To disconnect a sender, run `windline principal detach plugin:windline-photon:pho_usr_REPLACE`. New principal-based requests and pending replies stop matching that account. This does not cancel work already running.

Check that the Agent service user has permission to run the chosen inference provider and `context.prompt.read` when using Context. For the optional reaction tool, grant `photon.react` to both the sender and the plugin service and include `windline-photon/photon_react` if Agent has a tool allowlist.

### Migrate an existing route

Upgrade Windline Agent and Photon together. Keep the current plugin service account, API key and session grants. Attach the verified sender to their actual Windline user as above. Remove `userId` from the route, keep `senderId` if you want to restrict the route to that sender, then validate and restart. Only enable `trusted` and `interactions` for a private owner chat.

A route with an explicit `userId` still uses legacy login delegation and ignores sender principal attachments. It requires the service to have the mapped user's mint permission and effective grants. Remove any obsolete grants after migration. A route without `userId` never falls back to legacy login.

## Configure routes

Add the following to the Windline home's `config.toml`. Here the first sender gets a new session per direct chat in the given Windline project. The second route connects a direct conversation to an existing session. Its attached owner can answer approvals.

```toml
[windline-photon]
enabled = true
xmlMode = false
projectId = "pho_prj_REPLACE"

[[windline-photon.routes]]
senderId = "pho_usr_FIRST"
projectId = "WINDLINE_PROJECT_ID"

[[windline-photon.routes]]
spaceId = "pho_spc_SECOND"
sessionId = "WINDLINE_SESSION_ID"
mode = "reply"
trusted = true
interactions = true
toolUpdates = true
```

To enable XML Mode, set `xmlMode = true` under `[windline-photon]`, enable Context, grant `windline permission grant photon-service context.entries.write`, and restart the runtime. Sessions with an active outgoing iMessage binding get a static guide to formatting, effects and mentions. The guide tells the model to use XML only for iMessage replies.

Photon sends those replies as XML. Replies longer than 3,500 characters go out as plain text, including any tags, to avoid splitting XML across messages. Status notices stay plain. With XML Mode off, iMessage replies use Markdown for emphasis and strikethrough.

The top-level `projectId` is Photon’s project. Each route needs exactly one Windline `projectId` or `sessionId`. A binding is keyed by Photon project, space and receiving agent. An exact space rule overrides sender-only matching for the entire space. Omitting `senderId` accepts only attached humans in that direct space. Do not mix a space-only route and sender rules for the same space. Group conversations always require explicit space and sender IDs. Add one rule per permitted participant with the same target and mode.

| Mode | Behavior |
| --- | --- |
| `reply` (default) | Deliver the result of turns submitted from this conversation. |
| `subscribe` | Also forward future completed turns started outside Photon, including UI and automation turns. Requires an explicit space and a message from the session owner to establish the subscription. |
| `inbound` | Start turns without sending messages back to Photon. |

Existing sessions and trusted routes require an explicit space. New sessions start in Manual approval mode. Input defaults to untrusted. Only an explicitly trusted direct message from the owner outside email can use the session's automatic approval settings. Group and email messages remain untrusted. Headers only supply context.

```sh
windline config validate
windline runtime restart
windline plugin photon bindings
```

Start the runtime with `windline runtime` if it is not running. Send a new message after the listener connects. The first connection starts at the current cursor. Existing message history is not imported. The bindings command lists saved mappings after the first accepted message. Restart after route or credential changes. Removing a route stops matching its traffic. Deleting a session removes its bindings and pending deliveries. An archived session receives no new messages.

## Replies, approvals and tools

Replies use the original receiving agent and space. The plugin sends final assistant text and explicit file outputs, excluding reasoning, tool payloads and intermediate commentary. Messages with text, grouped content, attachments, voice or stickers are accepted when available. The incoming limit is ten files and 20 MiB combined. Reactions and typing events do not start turns. [Photon's sending rules](https://photon.codes/docs/beta/get-started/send-messages) vary by platform. Email replies can reach other recipients in the thread. Voice calls and channel provisioning are outside this plugin.

Enable `toolUpdates` to send Windline tool names as work starts. With `interactions` enabled on a trusted owner DM, the plugin forwards approvals and questions for turns originating in that chat. Approval prompts can contain tool arguments. Use the exact ID from the prompt with `/approve ID`, `/deny ID`, `/answer ID TEXT` or `/choose ID OPTION`. An unrelated sender, another chat, or a stale ID cannot answer a prompt. The Windline UI can also answer. When a chat cannot answer, Photon sends a waiting notice without tool arguments or approval commands. These notices apply to the originating turn. A child session has its own approval mode and interactions. These commands are reserved.

The optional `photon_react` tool takes an `emoji` string. It targets only the incoming message for the current trusted owner turn. It cannot choose an arbitrary recipient. Reaction support depends on the channel.

## Reliability and development

The private plugin database stores message identifiers, bindings, outstanding run IDs and a cursor per project. Agent stores transcripts and attachments. Reconnects resume from the last processed sequence within Photon’s replay window. An invalid event or processing error can delay later messages until resolved. A cursor of zero starts at the live edge. Pending replies survive restarts and retry up to ten times with stable Photon idempotency keys. The plugin tracks API acceptance, not subsequent carrier delivery. Approval, question and waiting notices retry transient send failures with bounded exponential backoff (up to 6 attempts, 2s to 30s) during session-state polling, reusing stable Photon idempotency keys and avoiding duplicate in-flight sends. Stale notices are cancelled or pruned once answered, expired, ended or detached. Notice retry state is kept in memory only (not persisted across restarts), retries stop after 6 failed attempts or when the turn ends, and `toolUpdates` progress notices remain best effort without retry.

For development, keep Core, Agent and Context in sibling checkouts and build Core's SDK first. The tests use isolated Windline homes, a local Photon simulator and a fixture inference provider. For a direct production dependency install without lifecycle scripts, use `bun install --production --ignore-scripts`.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```
