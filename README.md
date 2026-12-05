# content-pilot

Self-hosted AI website editor. A client opens a **live preview session** for their website repo and chats with an AI editor while watching the changes render in real time; on publish the edits are committed and pushed to GitHub, and your existing CI/CD deploys them.

- **Dashboard** — live sessions with full transcripts, workspaces, API keys. Single admin account.
- **API** — `x-api-key` (server-to-server) or short-lived edit-token (client site) secured endpoints to open sessions, send messages, and stream events.
- **Preview supervisor** — one ephemeral dev server + AI chat per repo, with guardrails:
  - Content-only editing scope; the AI edits inside a clone, the supervisor does all git operations.
  - Secrets, lockfiles, `package.json`, and `.github/` are blocked from any commit.
  - Per-repo provider: Gemini by default (cheap), Claude for paying clients.
  - Token diet: the file for the page being edited (plus its components) is inlined into every request, uploaded images are placed by the server so the AI only adds the reference, and Gemini runs with a replacement system prompt, six tools and LOW thinking. `/skill` messages inline the repo's `.claude/skills/<name>/SKILL.md` for Gemini (Claude's harness expands them itself). `pnpm exec tsx scripts/gemini-probe.ts <projectId> "<message>"` measures one message's tokens and tool calls against a clone.

## Requirements

- Postgres
- `git` and access to the AI provider (Claude Agent SDK via API key, or the Gemini CLI) available to the supervisor
- A GitHub App (Contents read/write) installed on the target repos — set `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`

## Local development

Previews need TWO processes running side by side — the web app and the preview supervisor:

```sh
pnpm install
docker compose up -d db          # Postgres on :5433
cp .env.example .env             # fill GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY, BETTER_AUTH_SECRET, provider keys (app creds optional locally — git falls back to your credential helper)
pnpm db:migrate                  # create / update tables from drizzle/
pnpm dev                         # dashboard on http://localhost:3010
pnpm preview                     # preview supervisor (separate terminal) — REQUIRED, or sessions hang at "starting"
```

Get a repo's id: `gh api repos/<owner>/<repo> --jq .id`

First visit to the dashboard creates the admin account (sign-up locks afterward).

## Self-hosting (Coolify / Docker)

A multi-arch image is published to GHCR on every push to `main`:

```
ghcr.io/<owner>/content-pilot:latest
```

1. Create a Postgres resource and a new service from the image above.
2. Set env vars: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` (public URL), `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` (base64 PEM), `EDIT_TOKEN_SECRET` (shared with the hub), `ENV_ENCRYPTION_KEY` (encrypts project preview env values), and the provider keys.
3. Attach two persistent volumes:
   - `/data/workspace` — repo clones, plus the Gemini CLI home (`.gemini-home`), per-session Gemini system prompts (`.cp-prompts`) and staged uploads (`.uploads`)
   - `/home/nextjs/.claude` — provider auth
4. Deploy, open the URL, create the admin account, generate an API key.

The container applies pending migrations (`src/db/migrate.ts`, from the committed `drizzle/` folder), then starts the preview supervisor and the web server; if either process dies the container exits and your orchestrator restarts it.

## API

Endpoints accept either an `x-api-key` header (server-to-server) or a Bearer edit-token minted by the hub for a specific repo (client site). CORS is open — the edit-token is the security boundary.

| Method | Path | Description |
| --- | --- | --- |
| POST | `/api/v1/sessions` | Create or join a live session: `{ projectId, owner, repo, source?, requestedBy?, branch? }` (`projectId` = the hub project uuid; one workspace per project). `branch` runs the session on a named branch (commits persist there); omitted = ephemeral `preview/<id>` off the default branch. 409 `branch_mismatch` when the project's live session is on another branch (close it first) |
| GET | `/api/v1/sessions?projectId=` | Current session for a project (omit `projectId`, api-key only, for all live sessions) |
| GET | `/api/v1/sessions/:id` | Session status |
| POST | `/api/v1/sessions/:id/messages` | Send a chat message (queues an AI edit turn) |
| GET | `/api/v1/sessions/:id/events` | SSE stream of status / chat / commit events (resumable via `Last-Event-ID`) |
| POST | `/api/v1/sessions/:id/heartbeat` | Keep the session alive |
| POST | `/api/mcp` | MCP endpoint (Streamable HTTP, OAuth bearer) — see *MCP connector* |
| GET | `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource` | OAuth discovery for the connector |
| GET/POST | `/mcp/oauth/{authorize,callback,token,register}` | OAuth 2.1 server for the connector |

Session statuses: `starting → installing → ready` (live); `paused` when idle-parked; `needs_config` when the site folder can't be resolved; plus `failed`, `closed`, `published`, `expired`.

## MCP connector (Claude.ai / ChatGPT / Gemini)

Pilot is also a remote MCP server. A hub user adds `https://pilot.alisamadii.com/api/mcp` as a custom connector (Claude: Settings → Connectors → Add custom connector; ChatGPT: chatgpt.com/plugins → Add custom MCP server; Gemini: gemini.google.com → Customize → Connectors → + Custom, web only), signs in through the Client Hub, and can then say "edit my site": the host AI opens a live preview (rendered in the chat as an MCP App), edits the workspace clone directly through file tools (HMR shows every change live), and publishes when told to. **No Gemini / provider API key is used on this path** — the host model is the only AI; pilot boots the dev server, guards paths, verifies each write against the running site, commits, and publishes.

Tools: `list_projects`, `open_preview`, `get_preview_status` (+ `app_preview_status`, panel-only), `get_site_overview`, `list_files`, `read_file`, `search_files`, `edit_file`, `write_files`, `replace_in_files`, `list_changes`, `revert_files`, `publish`, `close_preview`. Every write is one verified commit on the session branch (forbidden paths refused, JSON validity + dev-server 5xx probe, auto-revert on failure) and shows up in the hub transcript as "Edited from <client>: …".

### OAuth

Pilot is the OAuth 2.1 authorization server (RFC 8414 metadata at `/.well-known/oauth-authorization-server`, protected-resource metadata at `/.well-known/oauth-protected-resource[/api/mcp]`, DCR at `/mcp/oauth/register`, PKCE S256, rotating refresh tokens; Gemini clients, recognised by their `oauth-redirect*.googleusercontent.com` redirect URIs, keep one persistent refresh token because Google requires it, and are stored as "Gemini" whatever `client_name` they send). Identity comes from the hub: `/mcp/oauth/authorize` bounces the browser to `{HUB_URL}/mcp/authorize`, the hub signs the user in and redirects back to `/mcp/oauth/callback` with a signed grant. Tables: `mcp_oauth_*` (all secrets hashed).

### Hub contract

All three use the edit-token HMAC scheme (`base64url(payload).base64url(hmacSHA256)`, shared `EDIT_TOKEN_SECRET`) with a `scope` claim.

| Hub endpoint | Direction | Contract |
| --- | --- | --- |
| `GET /mcp/authorize?return_to=&state=&client_name=` | browser | Requires login + consent. `return_to` must be `${CONTENT_PILOT_URL}/mcp/oauth/callback`. Approve → `302 {return_to}?state=<state>&grant=<token>` with payload `{ scope:"mcp-grant", sub, email?, name?, nonce:<state>, exp: now+300 }`. Deny → `…?state=<state>&error=access_denied`. |
| `POST {HUB_API_URL}/api/pilot/mcp/projects` | pilot → hub api, `Authorization: Bearer <{scope:"mcp-hub", sub, exp}>` | `{ projects: [{ id, name, owner, repo, source:"github"\|"upload", branch?, commitAuthorName?, commitAuthorEmail?, websiteUrl?, canPublish }], excluded: [{ id, name, reason:"role"\|"plan", plan }] }` — `projects` = what `sub` may edit (content-editor+ and a plan with `ai-chat`); `excluded` = visible websites left out and why, which the AI relays instead of "no websites". |
| `POST {HUB_API_URL}/api/pilot/mcp/publish` `{ projectId, sessionId }` | pilot → hub api, same bearer | Runs the hub's publish as `sub` (same path as the hub Publish button: pilot publish API, close, branch cleanup; the host deploys from GitHub) → `{ merged, sha }` or `{ error, code: "merge_conflict"\|"busy"\|"forbidden" }`. |

Env: `HUB_URL` (hub web origin, `https://app.alisamadii.com`), `HUB_API_URL` (hub API origin, `https://api.alisamadii.com`; defaults to `HUB_URL`), `MCP_PUBLIC_URL` (defaults to `BETTER_AUTH_URL`), optional `PREVIEW_FRAME_ANCESTORS`, `MCP_EXTRA_REDIRECT_URIS`. Previews send `Content-Security-Policy: frame-ancestors` allowing the hub, Claude (`<sha256(mcpUrl)[0:32]>.claudemcpcontent.com`, logged at supervisor start), ChatGPT and Gemini (`scf.usercontent.goog`) sandboxes.

Local testing without the hub: `pnpm exec tsx scripts/mcp-stub-hub.ts` (needs `HUB_URL=HUB_API_URL=http://127.0.0.1:3999` and `CONTENT_PILOT_API_KEY`), then `pnpm exec tsx scripts/mcp-e2e.ts` runs discovery → DCR → authorize → tokens → every tool → publish against a real workspace. `npx @modelcontextprotocol/inspector` also works (loopback redirects are allowed).

Host notes: ChatGPT embeds the preview iframe for custom servers. Claude.ai renders the app for custom connectors, but embedded third-party sites are enabled only for some organizations and Claude Desktop ignores `frameDomains` today — the app then shows a status card with an "Open preview" button instead of the iframe. Gemini: custom connectors can only be added from the web app (not mobile), Workspace admins can block them, and whether its sandbox renders MCP Apps for custom connectors is unverified; the Gemini entry in `host-sequences.test.ts` is provisional until a real connect sequence is captured from the `[mcp]` log.

### Host compatibility tests

Claude.ai and ChatGPT each have quirks that only showed up live (see the
comments in `src/mcp/http.ts` and `src/mcp/resources.ts`). They are pinned by
unit tests so adding a third host cannot silently break the first two:

| Suite | What it locks down |
| --- | --- |
| `src/mcp/http.test.ts` | 401 challenge, `server/discover` → `-32601`, JSON-only `Accept`, CORS, 405s, log line |
| `src/mcp/host-sequences.test.ts` | replays each host's real connect sequence over HTTP; all steps must succeed |
| `src/mcp/host-contract.test.ts` | per-host `_meta.ui` (domain, frame domains, ChatGPT aliases), resource size cap |
| `src/mcp/server-contract.test.ts` | tool names, titles, all three annotations, which tools render the panel |
| `src/mcp/app/bridge.test.ts` | the panel's MCP Apps handshake against a fake host |
| `src/mcp/app/app-html.test.ts` | built panel: < 64 KB, no network loads, polls the app-only tool |
| `src/mcp/hub-client.test.ts` | pilot → hub token, project list shape, publish error mapping |
| `src/mcp/oauth/*.test.ts` | metadata, PKCE S256, redirect allowlist |

Adding a host: give it a `hostKind` in `src/mcp/resources.ts`, add its redirect
URI to `src/mcp/oauth/redirect-uri.ts`, capture its connect sequence from the
`[mcp]` log, and add it to `HOSTS` in `host-sequences.test.ts`. Run `pnpm test`.

## License

MIT
