import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { existsSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { buildRepoContext, type RepoContext } from '@/preview/repo-context';
import { listSessionChanges } from '@/preview/restore-files';
import { listSkills, loadSkill, type SkillInfo } from '@/preview/skills';
import { repoDir } from '@/worker/git';
import type { McpAuthContext } from '../auth-context';
import { listFiles, MAX_LIST_FILES, MAX_SEARCH_HITS, readFileCapped, searchFiles } from '../files';
import { loadSessionForMcp, touchActivity } from '../session-access';
import { sessionCommits } from './preview';
import { fail, ok, sessionIdSchema } from './shared';

/**
 * The site's skills (`.claude/skills/<name>/SKILL.md`) as an overview section,
 * so a host model can offer them as /name and load one with get_skill.
 */
export const skillsSection = (skills: SkillInfo[]) =>
  skills.length
    ? [
        "# Skills for this site (from .claude/skills/)",
        'The owner can run these by typing /name or asking for them. Call get_skill with the name first, then follow its steps.',
        ...skills.map((skill) => `- /${skill.name}${skill.description ? `: ${skill.description}` : ''}`),
      ].join('\n')
    : '';

/**
 * What a connector session learns about the site: the repo map, the site's
 * AGENTS.md notes and its skills. No editing rules on top: MCP has full
 * control, the site's own AGENTS.md is the only guidance.
 */
export const buildMcpOverview = async (dir: string): Promise<{ context: RepoContext; skills: SkillInfo[]; text: string }> => {
  const [context, skills] = await Promise.all([buildRepoContext(dir), listSkills(dir)]);
  const text = [context.text, skillsSection(skills)].filter(Boolean).join('\n\n');
  return { context, skills, text };
};

const openSessionDir = async (ctx: McpAuthContext, sessionId: string) => {
  const access = await loadSessionForMcp(ctx, sessionId);
  if (!access.ok) return access;
  const dir = repoDir(access.session.projectId);
  if (!existsSync(join(dir, '.git'))) {
    return { ok: false as const, error: 'The site files are not on the preview server yet. Poll get_preview_status until the session is ready.' };
  }
  return { ok: true as const, dir, session: access.session, project: access.project };
};

export const registerReadTools = (server: McpServer, ctx: McpAuthContext) => {
  server.registerTool(
    'get_site_overview',
    {
      title: 'Site overview',
      description:
        'Framework, page routes → source files, components, CMS data files, image folders, the site\'s AGENTS.md developer notes and its skills. Call once per session before editing.',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      const { context, skills, text } = await buildMcpOverview(opened.dir);
      await touchActivity(sessionId);
      const routes = [...context.routes.entries()].map(([path, file]) => ({ path, file }));
      return ok(text, {
        framework: context.framework,
        routes,
        components: context.components,
        cmsFiles: context.cmsFiles,
        imageDirs: context.imageDirs,
        publicDir: context.publicRel,
        skills,
      });
    }
  );

  server.registerTool(
    'get_skill',
    {
      title: 'Load a skill',
      description:
        "Load one of the site's skills (listed in the site overview) and return its step-by-step instructions. Call it when the user types /name or asks for a skill, then follow the steps.",
      inputSchema: {
        sessionId: sessionIdSchema,
        name: z.string().min(1).max(80).describe('Skill name, with or without the leading slash (e.g. "manage-faq").'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, name }) => {
      const opened = await openSessionDir(ctx, sessionId);
      if (!opened.ok) return fail(opened.error);
      const skillName = name.trim().replace(/^\//, '').toLowerCase();
      const skill = await loadSkill(opened.dir, skillName);
      await touchActivity(sessionId);
      if (!skill) {
        const available = (await listSkills(opened.dir)).map((s) => `/${s.name}`);
        return fail(
          `No skill named "${skillName}". ${available.length ? `Available: ${available.join(', ')}.` : 'This site has no skills.'}`
        );
      }
      return ok(
        [
          `# Skill /${skill.name} (${skill.dir}/SKILL.md)`,
          skill.uploads ? `Images for this skill go in \`${skill.uploads}/\`.` : '',
          skill.body,
        ]
          .filter(Boolean)
          .join('\n\n'),
        { name: skill.name, dir: skill.dir, uploads: skill.uploads ?? null }
      );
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
