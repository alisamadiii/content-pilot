import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// better-auth tables (email + password, single admin)
// ---------------------------------------------------------------------------

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const session = pgTable('session', {
  id: text('id').primaryKey(),
  expiresAt: timestamp('expires_at').notNull(),
  token: text('token').notNull().unique(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
});

export const account = pgTable('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamp('access_token_expires_at'),
  refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

export const verification = pgTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Domain tables
// ---------------------------------------------------------------------------

export const apiKey = pgTable('api_key', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  // sha256 of the plaintext key; plaintext is shown once at creation
  keyHash: text('key_hash').notNull().unique(),
  lastUsedAt: timestamp('last_used_at'),
  revokedAt: timestamp('revoked_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// Generic admin-editable key-value settings (e.g. max concurrent preview
// sessions). Defaults live in code; a row here overrides at runtime.
export const appSetting = pgTable('app_setting', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Live-preview AI sessions: an ephemeral dev server + Claude chat per repo.
// The preview supervisor (src/preview/) owns these rows end to end.
// ---------------------------------------------------------------------------

export const PREVIEW_SESSION_STATUS_VALUES = [
  'starting',
  'installing',
  'ready',
  'restarting',
  // Non-terminal, dormant: idle TTL hit — dev server killed and port freed,
  // but the workspace clone, preview/<id> branch, events, and claudeSessionId
  // are all retained. Revived by flipping back to 'starting' (project open or
  // an incoming message). Not "live": paused rows own no port or process.
  'paused',
  'failed',
  'closed',
  'published',
  'expired',
] as const;
export type PreviewSessionStatus =
  (typeof PREVIEW_SESSION_STATUS_VALUES)[number];

/** Statuses in which a session owns its repo clone and dev server. */
export const PREVIEW_SESSION_LIVE_STATUSES = [
  'starting',
  'installing',
  'ready',
  'restarting',
] as const;

export const previewSession = pgTable(
  'preview_session',
  {
    // nanoid(12), lowercase — doubles as the preview subdomain label and the
    // suffix of the git branch (preview/<id>).
    id: text('id').primaryKey(),
    // The hub project (hub_project.id, a uuid): names the workspace dir and
    // scopes edit tokens + settings. Null only on rows from before the switch.
    projectId: text('project_id'),
    // Legacy pre-uuid key (GitHub repo id / synthetic upload id). Kept only so
    // scripts/migrate-project-ids.ts can map old rows; dropped afterwards.
    repoId: bigint('repo_id', { mode: 'number' }),
    // Where the workspace comes from: 'github' = cloned + pushed via the App;
    // 'upload' = extracted from a user-uploaded zip, local-only git (no origin).
    source: text('source').$type<'github' | 'upload'>().notNull().default('github'),
    // Denormalized like job — the supervisor never needs joins
    owner: text('owner').notNull(),
    repo: text('repo').notNull(),
    branch: text('branch').notNull(),
    status: text('status')
      .$type<PreviewSessionStatus>()
      .notNull()
      .default('starting'),
    // AI provider for this session's chat runs, bound at creation from the
    // per-project `ai_provider:<projectId>` setting. Default gemini (cheap); flipped
    // to claude per paying client. One provider per session — resume ids and
    // cost accounting are provider-specific, so switching provider means a new
    // session.
    provider: text('provider')
      .$type<'claude' | 'gemini'>()
      .notNull()
      .default('gemini'),
    // Dev-server runtime state, persisted for boot reconciliation
    port: integer('port'),
    pid: integer('pid'),
    // Agent CLI session id (Claude Code, or the Gemini CLI `init` event);
    // --resume target so the chat keeps conversational context across
    // messages. Provider-specific — one provider per session.
    claudeSessionId: text('claude_session_id'),
    // Latest cumulative total_cost_usd the SDK reported for the resumed
    // conversation. Per-message cost is stored as the DELTA against this
    // (the SDK's per-run total includes all prior messages), so summing
    // message costs stays correct.
    claudeCostUsd: doublePrecision('claude_cost_usd'),
    // Client-facing error when status = failed
    error: text('error'),
    requestedBy: text('requested_by'),
    // Commit identity for this session's pushes. The hub passes the project
    // owner's GitHub login + noreply email (derived from the App installation)
    // so services like Netlify that license git contributors see a known
    // collaborator, not our bot. Null → the GIT_AUTHOR_* env fallback.
    commitAuthorName: text('commit_author_name'),
    commitAuthorEmail: text('commit_author_email'),
    lastActivityAt: timestamp('last_activity_at').notNull().defaultNow(),
    // Set when the idle sweep emits a warning; cleared (via a fresh
    // lastActivityAt) on the next user message. Guards the ~60s sweep against
    // re-emitting the warning every pass.
    idleWarnedAt: timestamp('idle_warned_at'),
    // Set by the "discard" action; the supervisor resets preview/<id> back to
    // production main, clears the AI context + transcript, then nulls this.
    resetRequestedAt: timestamp('reset_requested_at'),
    // Set by the "pause" action; the supervisor aborts the in-flight AI run,
    // then nulls this.
    cancelRequestedAt: timestamp('cancel_requested_at'),
    // Set by the "restart" action (with cancel + reset) and by an env-values
    // save; the supervisor respawns the dev server (fresh env), then nulls this.
    devRestartRequestedAt: timestamp('dev_restart_requested_at'),
    closedAt: timestamp('closed_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_preview_session_project_status').on(table.projectId, table.status),
  ]
);

export const PREVIEW_MESSAGE_STATUS_VALUES = [
  'queued',
  'running',
  'done',
  'failed',
  'rejected',
] as const;
export type PreviewMessageStatus =
  (typeof PREVIEW_MESSAGE_STATUS_VALUES)[number];

export const previewMessage = pgTable(
  'preview_message',
  {
    id: serial('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    role: text('role').$type<'user' | 'assistant'>().notNull(),
    content: text('content').notNull(),
    // Page/element context (viewed page URL, clicked element source ref + text)
    // prepended to the Claude prompt so it locates the target without scanning
    // the repo. Never shown in the chat transcript — display uses `content`.
    context: text('context'),
    status: text('status')
      .$type<PreviewMessageStatus>()
      .notNull()
      .default('queued'),
    commitSha: text('commit_sha'),
    error: text('error'),
    // Full diagnostic behind a failed message (verify problem, stderr tail).
    // Admin dashboard only — never selected by client-facing routes.
    errorDetail: text('error_detail'),
    model: text('model'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    // Cache reads inside input_tokens — the hub shows "N tokens · M cached".
    cacheReadTokens: integer('cache_read_tokens'),
    costUsd: doublePrecision('cost_usd'),
    // Tool calls across every run of the message (incl. repairs): with the
    // timestamps, how hard the model worked for the edit.
    toolCalls: integer('tool_calls'),
    startedAt: timestamp('started_at'),
    finishedAt: timestamp('finished_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('idx_preview_message_session').on(table.sessionId, table.id)]
);

// Images the site owner attached in the hub chat. Bytes live OUTSIDE the
// repo clone (`<WORKSPACE_DIR>/.uploads/<sessionId>/<id>.<ext>`) so they can
// never reach `git add -A` and neither agent can open them; the agent only
// ever sees the owner's `description`. After a successful run the file is
// copied into the clone at `placedPath` (chosen by the agent) and committed.
// Rows + bytes are dropped on session reset/teardown.
export const previewAttachment = pgTable(
  'preview_attachment',
  {
    // 10-char lowercase alnum; doubles as the staged file name stem.
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    // Null until the message carrying it is posted (bound in that insert).
    messageId: integer('message_id'),
    originalName: text('original_name').notNull(),
    // image/webp | image/jpeg | image/png | image/gif (magic-byte sniffed)
    mime: text('mime').notNull(),
    bytes: integer('bytes').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    // Owner-written one-liner: the AI's only view of the image (alt text,
    // placement). Required at send time.
    description: text('description').notNull().default(''),
    // `<sessionId>/<id>.<ext>`, relative to uploadsRoot().
    stagedPath: text('staged_path').notNull(),
    // Repo-root-relative destination once placed, e.g.
    // `public/images/projects/ortega-kitchen-remodel.webp`. Informational.
    placedPath: text('placed_path'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_preview_attachment_session').on(table.sessionId, table.messageId),
  ]
);

export const PREVIEW_EVENT_TYPE_VALUES = [
  'status',
  'claude',
  'commit',
  'message-done',
  'session-error',
  // Idle sweep warns the client the session will expire soon; payload carries
  // { expiresAt }. Emitted once per idle stretch (see previewSession.idleWarnedAt).
  'session-idle-warning',
  // Discard: the preview branch was reset to production; context + transcript
  // cleared. The client refetches the (now empty) transcript.
  'reset',
  // The dev server was respawned (restart action or new env values); the
  // client reloads the preview frame.
  'restarted',
] as const;
export type PreviewEventType = (typeof PREVIEW_EVENT_TYPE_VALUES)[number];

// SSE backing store: every chat/session event is a row so reconnecting
// clients replay losslessly via Last-Event-ID. Pruned on session close.
export const previewEvent = pgTable(
  'preview_event',
  {
    id: serial('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    messageId: integer('message_id'),
    type: text('type').$type<PreviewEventType>().notNull(),
    // JSON payload, shape depends on type
    data: text('data').notNull(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [index('idx_preview_event_session').on(table.sessionId, table.id)]
);


// ---------------------------------------------------------------------------
// Netlify deploys (upload projects)
// ---------------------------------------------------------------------------

export const NETLIFY_DEPLOY_STATUS_VALUES = [
  'queued',
  'building',
  'uploading',
  'ready',
  'error',
  // A newer publish of the same project was queued before this one ran.
  'skipped',
] as const;
export type NetlifyDeployStatus = (typeof NETLIFY_DEPLOY_STATUS_VALUES)[number];

// One row per hub publish of an upload project: build the default branch and
// upload the output to the project's Netlify site. The Netlify token is never
// stored: it lives in the API process's memory for the queued job only.
export const netlifyDeploy = pgTable(
  'netlify_deploy',
  {
    id: serial('id').primaryKey(),
    projectId: text('project_id').notNull(),
    // Default-branch commit that was built (resolved when the job starts).
    sha: text('sha').notNull().default(''),
    siteId: text('site_id').notNull(),
    status: text('status').$type<NetlifyDeployStatus>().notNull().default('queued'),
    // Client-facing failure message.
    error: text('error'),
    netlifyDeployId: text('netlify_deploy_id'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    finishedAt: timestamp('finished_at'),
  },
  (table) => [index('idx_netlify_deploy_project').on(table.projectId, table.id)]
);

// ---------------------------------------------------------------------------
// MCP connector OAuth 2.1 (Claude.ai / ChatGPT custom connectors). Pilot is
// the authorization server; identity comes from the hub via a signed grant
// assertion. Codes, tokens and client secrets are stored as sha256 hex only.
// ---------------------------------------------------------------------------

export const MCP_CLIENT_KIND_VALUES = ['dcr', 'cimd'] as const;
export type McpClientKind = (typeof MCP_CLIENT_KIND_VALUES)[number];

// One row per OAuth client: dynamically registered (RFC 7591, id `mcp_…`) or
// a Client ID Metadata Document (id = its https URL).
export const mcpOauthClient = pgTable('mcp_oauth_client', {
  id: text('id').primaryKey(),
  kind: text('kind').$type<McpClientKind>().notNull().default('dcr'),
  clientName: text('client_name'),
  // JSON string[]
  redirectUris: text('redirect_uris').notNull(),
  tokenEndpointAuthMethod: text('token_endpoint_auth_method').notNull().default('none'),
  clientSecretHash: text('client_secret_hash'),
  // JSON string[]
  grantTypes: text('grant_types').notNull(),
  // Raw registration document, JSON.
  metadata: text('metadata').notNull().default('{}'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  refreshedAt: timestamp('refreshed_at'),
});

// A pending /authorize request while the user is over on the hub. Its id is
// the `state` pilot sends to the hub and the nonce the hub signs back.
export const mcpOauthAuthzRequest = pgTable('mcp_oauth_authz_request', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  // The client's own state, echoed back on redirect.
  clientState: text('client_state'),
  scope: text('scope'),
  resource: text('resource'),
  expiresAt: timestamp('expires_at').notNull(),
  consumedAt: timestamp('consumed_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

// The consent: hub user `sub` connected client `clientId`. Tokens hang off it;
// revoking the grant kills every token.
export const mcpOauthGrant = pgTable(
  'mcp_oauth_grant',
  {
    id: serial('id').primaryKey(),
    clientId: text('client_id').notNull(),
    sub: text('sub').notNull(),
    email: text('email'),
    name: text('name'),
    // JSON GrantProject[] — snapshot of the hub's project list for `sub`,
    // refreshed on list_projects / open_preview; the fallback when the hub
    // is unreachable.
    projects: text('projects').notNull().default('[]'),
    projectsRefreshedAt: timestamp('projects_refreshed_at'),
    // JSON string[] of project ids the user ticked at consent; null = no
    // restriction. Applied on top of whatever the hub lists, every time.
    allowedProjects: text('allowed_projects'),
    scope: text('scope'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    revokedAt: timestamp('revoked_at'),
  },
  (table) => [index('idx_mcp_oauth_grant_sub').on(table.sub)]
);

export const mcpOauthCode = pgTable('mcp_oauth_code', {
  codeHash: text('code_hash').primaryKey(),
  grantId: integer('grant_id').notNull(),
  clientId: text('client_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  resource: text('resource'),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
});

export const MCP_TOKEN_KIND_VALUES = ['access', 'refresh'] as const;
export type McpTokenKind = (typeof MCP_TOKEN_KIND_VALUES)[number];

// Access + refresh tokens. Refresh tokens rotate: `rotated_at` marks a spent
// one, and a spent token presented again revokes the whole `family_id`.
export const mcpOauthToken = pgTable(
  'mcp_oauth_token',
  {
    tokenHash: text('token_hash').primaryKey(),
    kind: text('kind').$type<McpTokenKind>().notNull(),
    grantId: integer('grant_id').notNull(),
    familyId: text('family_id').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    revokedAt: timestamp('revoked_at'),
    rotatedAt: timestamp('rotated_at'),
    lastUsedAt: timestamp('last_used_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
  },
  (table) => [
    index('idx_mcp_oauth_token_grant').on(table.grantId),
    index('idx_mcp_oauth_token_family').on(table.familyId),
  ]
);
