# Windline Photon

Connect a [Photon Beta project](https://photon.codes/docs/beta/get-started/introduction) to Windline. Each incoming chat can continue an existing Agent session or start a new one. The session owner governs execution. The plugin owns the bindings, replay cursor and outbound delivery queue.

The plugin uses `@photon-ai/api` with API date `2026-07-01`. It opens an outbound [Socket.IO event stream](https://photon.codes/docs/beta/get-started/receive-messages). It needs no public webhook or listening port. Each installation handles one Photon project.

## Install

Use Bun, Windline Core, Windline Agent with SDK 0.4.1 message deduplication, and an inference provider. Install Windline Context for sender and timestamp decorations. Configure a working project or Agent default model first.

From the plugin checkout, install a snapshot into your Windline home.

```sh
windline plugin install --local "$PWD" --copy
windline plugin list
```

The listener starts disabled. [Create a Photon project and API key](https://photon.codes/docs/beta/get-started/project) with `project:read` and `project:write`. Connect a messaging channel in Photon and send it a test message from your device. Supply `PHOTON_PROJECT_ID` and `PHOTON_API_KEY` in the environment of both the CLI and the Windline runtime. For a service you can instead configure `projectId` and `apiKeySecret = "secret:ID:PROVIDER"` under `[windline-photon]`. Grant the plugin service user `secret.plugin.windline-photon.read` for a plugin-scoped secret. Keep API keys out of TOML.

Find the Photon sender and space IDs and the target Windline project or session.

```sh
windline plugin photon recent
windline plugin agent project list --json
windline plugin agent session list --json
```

The first command lists IDs and platform information for the last 20 received messages. Verify the sender through a known conversation before mapping an identity. The IDs in the examples below are placeholders.

## Authorize a sender

Map each Photon human ID to a Windline user. A plugin-created session belongs to the user who sent the first accepted message. Binding an existing session preserves its owner. Each additional writer needs read and write access to that session. Every writer can influence work executed with the owner's permissions. Only bind a shared chat to a session whose contents and capabilities are appropriate for everyone in the chat.

For a new installation the following example creates a limited user and a service account. Skip account creation and principal attachment for accounts and bindings you already have. Check your existing grants first.

```sh
windline user create chat-user
windline user create photon-service
windline principal attach plugin:windline-photon photon-service
windline permission grant chat-user agent.projects.read agent.sessions.create inference.run
windline permission grant photon-service authentication.chat-user.mintToken \
  agent.projects.read agent.sessions.create inference.run context.decorators.write
```

Core requires the service user to have the mapped user's mint permission and all of that user's effective grants to issue a login. The example uses a dedicated user to keep this set small. Run `windline user info chat-user` to review grants. For IDs with special characters use the encoded mint node from the user's grants. The plugin rejects mappings to root. It caches a short-lived delegation in memory and stores no login tokens in its database.

Check that the Agent service user also has `agent.sessions.create`, permission to run the chosen inference provider, and `context.prompt.read` when using Context. Grant any required tool or provider permissions to the corresponding accounts. For the optional reaction tool, grant `photon.react` to both chat-user and photon-service and include `windline-photon/photon_react` if Agent has a tool allowlist.

## Configure routes

Add the following to the Windline home's `config.toml`. Here the first sender gets a new session per direct chat in the given Windline project. The second chat continues an existing session and can answer approvals.

```toml
[windline-photon]
enabled = true
projectId = "pho_prj_REPLACE"

[[windline-photon.routes]]
senderId = "pho_usr_FIRST"
userId = "chat-user"
projectId = "WINDLINE_PROJECT_ID"

[[windline-photon.routes]]
senderId = "pho_usr_SECOND"
userId = "chat-user"
spaceId = "pho_spc_SECOND"
sessionId = "WINDLINE_SESSION_ID"
mode = "reply"
trusted = true
interactions = true
toolUpdates = true
```

The top-level `projectId` is Photon’s project. Each route needs exactly one Windline `projectId` or `sessionId`. A binding is keyed by Photon project, space and receiving agent. An exact space rule overrides sender-only matching for the entire space. Group conversations always require explicit space and sender IDs. Add one rule per permitted participant with the same target and mode.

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

Enable `toolUpdates` to send Windline tool names as work starts. With `interactions` enabled on a trusted owner DM, the plugin forwards approvals and questions for turns originating in that chat. Approval prompts can contain tool arguments. Use the exact ID from the prompt with `/approve ID`, `/deny ID`, `/answer ID TEXT` or `/choose ID OPTION`. An unrelated sender, another chat, or a stale ID cannot answer a prompt. The Windline UI can also answer. These commands are reserved.

The optional `photon_react` tool takes an `emoji` string. It targets only the incoming message for the current trusted owner turn. It cannot choose an arbitrary recipient. Reaction support depends on the channel.

## Reliability and development

The private plugin database stores message identifiers, bindings, outstanding run IDs and a cursor per project. Agent stores transcripts and attachments. Reconnects resume from the last processed sequence within Photon’s replay window. An invalid event or processing error can delay later messages until resolved. A cursor of zero starts at the live edge. Pending replies survive restarts and retry up to ten times with stable Photon idempotency keys. The plugin tracks API acceptance, not subsequent carrier delivery. Progress notices and prompts are best effort.

For development, keep Core, Agent and Context in sibling checkouts. Build Core's SDK first. The tests use isolated Windline homes, a local Photon simulator and a fixture inference provider.

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
```
