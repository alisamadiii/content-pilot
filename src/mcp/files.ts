import { execFile } from 'child_process';
import { readFile, stat } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { IMAGE_PATH, resolveRepoPath } from '../preview/file-diff';
import { findSessionForbiddenPaths } from '../worker/guardrails';

const execFileAsync = promisify(execFile);

/**
 * DB-free file layer behind the MCP read/write tools. Every path goes through
 * `safeRepoPath` first: it must stay inside the clone, never touch .git, and
 * never be one of the session-forbidden files (secrets, package manifests,
 * lockfiles, CI) — for reads too, so a secret never leaves the box.
 */
export const MAX_READ_CHARS = 60_000;
export const MAX_READ_BYTES = 2 * 1024 * 1024;
export const MAX_LIST_FILES = 500;
export const MAX_SEARCH_HITS = 200;
export const MAX_SEARCH_LINE_CHARS = 300;
export const MAX_WRITE_CHARS = 400_000;
export const MAX_WRITE_TOTAL_CHARS = 1_000_000;

const BINARY_EXT = /\.(woff2?|ttf|otf|eot|pdf|zip|gz|mp[34]|webm|mov|lock)$/i;

export type PathCheck = { ok: true; path: string } | { ok: false; error: string };

export const safeRepoPath = (dir: string, input: string): PathCheck => {
  const rel = resolveRepoPath(dir, input);
  if (!rel) return { ok: false, error: `"${input}" is not a path inside the site.` };
  if (rel === '.git' || rel.startsWith('.git/')) {
    return { ok: false, error: `"${rel}" is git metadata and cannot be touched.` };
  }
  if (findSessionForbiddenPaths([rel]).length) {
    return {
      ok: false,
      error: `"${rel}" is protected (secrets, package manifests, lockfiles, CI and node_modules are off limits in a preview session).`,
    };
  }
  return { ok: true, path: rel };
};

const runGit = async (dir: string, args: string[]) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd: dir,
    timeout: 60_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return stdout;
};

/** Minimal glob → RegExp: `**` any depth, `*` within a segment, `?` one char. */
export const globToRegExp = (glob: string): RegExp => {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(out + '$');
};

/**
 * Tracked + untracked (not ignored) files, so node_modules/dist/.env never
 * show up and a freshly written file does. Forbidden paths are filtered out.
 */
export const listFiles = async (
  dir: string,
  options: { dir?: string; glob?: string; limit?: number } = {}
): Promise<{ files: Array<{ path: string; bytes: number }>; truncated: boolean }> => {
  const limit = Math.min(options.limit ?? 200, MAX_LIST_FILES);
  const scope: string[] = [];
  let prefix = '';
  if (options.dir && options.dir !== '.' && options.dir !== '/') {
    const checked = safeRepoPath(dir, options.dir);
    if (!checked.ok) throw new Error(checked.error);
    scope.push('--', checked.path);
    prefix = `${checked.path}/`;
  }
  const raw = await runGit(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', ...scope]);
  // The glob is relative to `dir` when one is given (`src/pages` + `*.astro`).
  const matcher = options.glob ? globToRegExp(options.glob) : null;
  const all = raw
    .split('\0')
    .filter(Boolean)
    .filter((path) => !findSessionForbiddenPaths([path]).length)
    .filter((path) => !matcher || matcher.test(path.startsWith(prefix) ? path.slice(prefix.length) : path))
    .sort();
  const slice = all.slice(0, limit);
  const files = await Promise.all(
    slice.map(async (path) => {
      try {
        const info = await stat(join(dir, path));
        return { path, bytes: info.size };
      } catch {
        return { path, bytes: 0 };
      }
    })
  );
  return { files, truncated: all.length > slice.length };
};

export type ReadResult =
  | { ok: true; path: string; content: string; totalLines: number; truncated: boolean }
  | { ok: false; error: string };

export const readFileCapped = async (
  dir: string,
  input: string,
  range: { startLine?: number; endLine?: number } = {}
): Promise<ReadResult> => {
  const checked = safeRepoPath(dir, input);
  if (!checked.ok) return checked;
  const { path } = checked;
  if (IMAGE_PATH.test(path) || BINARY_EXT.test(path)) {
    return { ok: false, error: `"${path}" is a binary file; reference it by path instead of reading it.` };
  }
  let info;
  try {
    info = await stat(join(dir, path));
  } catch {
    return { ok: false, error: `"${path}" does not exist.` };
  }
  if (info.isDirectory()) return { ok: false, error: `"${path}" is a directory; use list_files.` };
  if (info.size > MAX_READ_BYTES) {
    return { ok: false, error: `"${path}" is ${info.size} bytes — too large to read.` };
  }
  const text = await readFile(join(dir, path), 'utf8');
  const lines = text.split('\n');
  const totalLines = lines.length;
  const start = Math.max(1, range.startLine ?? 1);
  const end = Math.min(totalLines, range.endLine ?? totalLines);
  if (start > end) return { ok: false, error: `Line range ${start}-${end} is empty (file has ${totalLines} lines).` };
  let content = lines.slice(start - 1, end).join('\n');
  let truncated = end < totalLines || start > 1;
  if (content.length > MAX_READ_CHARS) {
    content = content.slice(0, MAX_READ_CHARS);
    truncated = true;
  }
  return { ok: true, path, content, totalLines, truncated };
};

export type SearchHit = { path: string; line: number; text: string; before?: string; after?: string };

/** Literal, case-insensitive search over tracked + untracked text files via git grep. */
export const searchFiles = async (
  dir: string,
  query: string,
  options: { include?: string[]; maxResults?: number } = {}
): Promise<{ hits: SearchHit[]; truncated: boolean }> => {
  const max = Math.min(options.maxResults ?? 50, MAX_SEARCH_HITS);
  const scope: string[] = [];
  for (const item of options.include ?? []) {
    const checked = safeRepoPath(dir, item);
    if (checked.ok) scope.push(checked.path);
  }
  let stdout = '';
  try {
    stdout = await runGit(dir, [
      'grep',
      '-n',
      '-I',
      '-i',
      '-C1',
      '--fixed-strings',
      '--untracked',
      '-e',
      query,
      '--',
      ...(scope.length ? scope : ['.']),
    ]);
  } catch (error) {
    // Exit status 1 = no matches.
    const code = (error as { code?: number }).code;
    if (code === 1) return { hits: [], truncated: false };
    throw error;
  }
  // With -C1 git grep prints matches as `path:line:text` and context lines as
  // `path-line-text`, groups separated by `--`. Index every line so each hit
  // can carry its neighbours.
  const lines = new Map<string, string>();
  const matches: Array<{ path: string; line: number; text: string }> = [];
  for (const raw of stdout.split('\n')) {
    if (!raw || raw === '--') continue;
    const m = /^(.*?)([:-])(\d+)\2(.*)$/.exec(raw);
    if (!m) continue;
    const path = m[1];
    const line = Number(m[3]);
    const text = m[4].trim().slice(0, MAX_SEARCH_LINE_CHARS);
    lines.set(`${path}\0${line}`, text);
    if (m[2] === ':') matches.push({ path, line, text });
  }
  const hits: SearchHit[] = [];
  let truncated = false;
  for (const hit of matches) {
    if (findSessionForbiddenPaths([hit.path]).length) continue;
    if (hits.length >= max) {
      truncated = true;
      break;
    }
    const before = lines.get(`${hit.path}\0${hit.line - 1}`);
    const after = lines.get(`${hit.path}\0${hit.line + 1}`);
    hits.push({ ...hit, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
  }
  return { hits, truncated };
};

export type Edit = { find: string; replace: string; replaceAll?: boolean };

export type ApplyEditsResult = { ok: true; text: string; applied: number } | { ok: false; error: string };

/**
 * Exact-string edits. Each `find` must occur exactly once unless `replaceAll`
 * — an ambiguous match is refused rather than guessed (same rule Claude Code's
 * Edit tool enforces), so the model adds context and retries.
 */
export const applyEdits = (text: string, edits: Edit[]): ApplyEditsResult => {
  let out = text;
  let applied = 0;
  for (const [i, edit] of edits.entries()) {
    if (!edit.find) return { ok: false, error: `Edit #${i + 1}: "find" is empty.` };
    if (edit.find === edit.replace) continue;
    const count = out.split(edit.find).length - 1;
    if (count === 0) {
      return { ok: false, error: `Edit #${i + 1}: the text to find was not found:\n${edit.find.slice(0, 200)}` };
    }
    if (count > 1 && !edit.replaceAll) {
      return {
        ok: false,
        error: `Edit #${i + 1}: the text to find occurs ${count} times; include more surrounding context so it is unique, or set replaceAll.`,
      };
    }
    out = edit.replaceAll ? out.split(edit.find).join(edit.replace) : out.replace(edit.find, () => edit.replace);
    applied += edit.replaceAll ? count : 1;
  }
  return { ok: true, text: out, applied };
};
