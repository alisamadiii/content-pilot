import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { existsSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { buildRepoContext } from '@/preview/repo-context';
import { listSessionChanges } from '@/preview/restore-files';
import type { Tier } from '@/lib/settings-rules';
import { repoDir } from '@/worker/git';
import type { McpAuthContext } from '../auth-context';
import { listFiles, MAX_LIST_FILES, MAX_SEARCH_HITS, readFileCapped, searchFiles } from '../files';
import { loadSessionForMcp, touchActivity } from '../session-access';
import { sessionCommits } from './preview';
import { fail, ok, sessionIdSchema } from './shared';

/**
 * The scope pilot's own agents work under (worker/guardrails SESSION_PROMPT),
 * restated for a host model that edits through tools instead of a system
 * prompt. Returned by get_site_overview so every connector session starts
 * from the same rules.
 */
const BASIC_RULE =
  "- FORBIDDEN: redesigning an entire page, and creating or deleting pages/routes. Explain warmly that those are for the owner's developer (or the Pro plan in the Client Hub).";
const PRO_RULE =
  "- ALSO ALLOWED on this website's Pro plan: creating new pages/routes (follow the site's existing page, layout and CMS patterns) and redesigning a page when the owner asks.";

const RULES_TEMPLATE = `Editing rules for this site (the owner watches a live preview; nothing goes live until publish):
- ALLOWED: any content, copy, image or SEO change; styling tweaks; editing existing components; adding new sections/components to an existing page; layout adjustments within a page; CMS data in _site.json, _pages.json and _collections/*.json.
{{SCOPE}}
- Never touch .env files, package.json, lockfiles, CI workflows or anything in .github/ — the tools refuse them. You cannot install dependencies or run commands; config changes do not take effect in the running preview.
- CMS contract: if the requested content lives in _site.json / _pages.json / _collections/*.json, edit the JSON value there (keep structure and keys intact) rather than hardcoding text in components. JSON must stay strictly valid — every write is verified against the dev server and discarded if it breaks a page; the error text comes back to you to fix.
- Site-wide styling (brand colours, fonts, spacing) is defined once as CSS variables/theme tokens in the global stylesheet. Change the token first, then use replace_in_files for any hardcoded literals — never read and edit files one by one for a literal swap.
- Remote images: put the URL directly in the CMS JSON field or a plain <img>; never route remote URLs through Astro <Image>/astro:assets, never edit astro.config for image domains.
- Never read or open image files; reference them by path. You cannot see images, so do not guess crops/object-position for photos.
- Payments, logins, forms that submit: you cannot wire these up — only add a button/link to a URL the owner gives you.
- A singular request ("the button") means exactly one element: if several could genuinely match, make no edit and ask which one, listing candidates by their current text. If one candidate clearly matches (the only "Error 404" label, the only hero headline), edit it.
- Small, unambiguous changes (copy, one image, one colour or size, removing one item, centering a block, making one element bigger) — just do them, in ONE write call, then say what changed in one sentence. The live preview is the confirmation step and the owner can revert from the panel: do not present a plan, options, or "my thoughts" first. Ask first only when (a) more than one element could be the target, (b) the change adds a new section, restructures a page's layout, or touches more than ~3 files, or (c) before publishing.
- Every write tool commits immediately (one commit per call); batch related edits into one write_files/edit_file call. Read a file at most once; after an edit the tool result is authoritative — do not re-read to verify. The preview updates automatically; never ask whether to publish unless the owner brings up going live.`;

/** The connector's editing rules for a workspace tier (Basic or Pro). */
export const editingRulesFor = (tier: Tier) =>
  RULES_TEMPLATE.replace('{{SCOPE}}', tier === 'pro' ? PRO_RULE : BASIC_RULE);

export const EDITING_RULES = editingRulesFor('basic');

const openSessionDir = async (ctx: McpAuthContext, sessionId: string) => {
  const access = await loadSessionForMcp(ctx, sessionId);
  if (!access.ok) return access;
  const dir = repoDir(access.session.projectId);
  if (!existsSync(join(dir, '.git'))) {
    return { ok: false as const, error: 'The site files are not on the preview server yet. Poll get_preview_status until the session is ready.' };
  }
  return { ok: true as const, dir, session: access.session, project: access.project, tier: access.tier };
};

export const registerReadTools = (server: McpServer, ctx: McpAuthContext) => {
  server.registerTool(
    'get_site_overview',
    {
      title: 'Site overview',
      description:
        'Framework, page routes → source files, components, CMS data files, image folders and developer notes for the site, plus the editing rules you must follow. Call once per session before editing.',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      const context = await buildRepoContext(opened.dir);
      await touchActivity(sessionId);
      const routes = [...context.routes.entries()].map(([path, file]) => ({ path, file }));
      const rules = editingRulesFor(opened.tier);
      return ok(`${context.text}\n\n${rules}`, {
        framework: context.framework,
        routes,
        components: context.components,
        cmsFiles: context.cmsFiles,
        imageDirs: context.imageDirs,
        publicDir: context.publicRel,
        editingRules: rules,
      });
    }
  );

  server.registerTool(
    'list_files',
    {
      title: 'List files',
      description:
        'List site files (tracked + untracked, ignoring node_modules/dist/secrets). Optional folder and glob (e.g. dir "src/components", glob "*.astro" or "**/*.json").',
      inputSchema: {
        sessionId: sessionIdSchema,
        dir: z.string().max(300).optional().describe('Folder to list, relative to the site root.'),
        glob: z.string().max(100).optional().describe('Glob relative to dir: * ** ?'),
        limit: z.number().int().min(1).max(MAX_LIST_FILES).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, dir, glob, limit }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      try {
        const result = await listFiles(opened.dir, { dir, glob, limit });
        const text = result.files.length
          ? `${result.files.map((f) => `${f.path} (${f.bytes} B)`).join('\n')}${result.truncated ? '\n… truncated; narrow with dir/glob.' : ''}`
          : 'No files match.';
        return ok(text, result);
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'Could not list files.');
      }
    }
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read file',
      description:
        'Read a text file from the site (optionally a line range). Large files are truncated — use startLine/endLine. Images and secrets cannot be read.',
      inputSchema: {
        sessionId: sessionIdSchema,
        path: z.string().min(1).max(500),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, path, startLine, endLine }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      const result = await readFileCapped(opened.dir, path, { startLine, endLine });
      if (!result.ok) return fail(result.error);
      const header = `${result.path} (${result.totalLines} lines${result.truncated ? ', partial' : ''})\n`;
      return ok(header + result.content, {
        path: result.path,
        totalLines: result.totalLines,
        truncated: result.truncated,
      });
    }
  );

  server.registerTool(
    'search_files',
    {
      title: 'Search files',
      description:
        'Find where text appears in the site (literal, case-insensitive), with one line of context around each hit. Usually enough to write the edit_file `find` text directly without read_file.',
      inputSchema: {
        sessionId: sessionIdSchema,
        query: z.string().min(2).max(200),
        include: z.array(z.string().max(300)).max(10).optional().describe('Limit to these folders/files.'),
        maxResults: z.number().int().min(1).max(MAX_SEARCH_HITS).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, query, include, maxResults }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      const result = await searchFiles(opened.dir, query, { include, maxResults });
      const text = result.hits.length
        ? `${result.hits
            .map((h) => [...(h.before ? [`${h.path}:${h.line - 1}  ${h.before}`] : []), `${h.path}:${h.line}: ${h.text}`, ...(h.after ? [`${h.path}:${h.line + 1}  ${h.after}`] : [])].join('\n'))
            .join('\n--\n')}${result.truncated ? '\n… more hits; narrow the query or include.' : ''}`
        : `No matches for "${query}".`;
      return ok(text, result);
    }
  );

  server.registerTool(
    'list_changes',
    {
      title: 'Unpublished changes',
      description: 'Files changed in this session compared to the live site, and the commits that would be published.',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      const changes = await listSessionChanges(opened.dir);
      const commits = await sessionCommits(opened.dir, changes.base);
      const text = changes.files.length
        ? `${changes.files.length} changed file(s):\n${changes.files.map((f) => `${f.status} ${f.path}`).join('\n')}\n\nCommits:\n${commits.map((c) => `${c.sha.slice(0, 7)} ${c.message}`).join('\n')}`
        : 'No unpublished changes.';
      return ok(text, { base: changes.base, files: changes.files, commits });
    }
  );
};
