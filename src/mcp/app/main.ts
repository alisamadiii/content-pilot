import { applyHostTheme, McpAppBridge } from './bridge';

/**
 * The in-chat preview app (MCP Apps view). Rendered by Claude.ai / ChatGPT in
 * a sandboxed iframe next to the open_preview / publish
 * tool results. It shows the live preview (nested iframe, when the host
 * allows the preview origin via frameDomains), the unpublished changes, and
 * Publish / Discard buttons that speak to the model through ui/message so the
 * decision stays in the transcript. Polls app_preview_status while visible.
 */
type ChangedFile = { path: string; status: string };
type Commit = { sha: string; message: string; at: string };
interface State {
  sessionId: string | null;
  projectName: string | null;
  status: string | null;
  error: string | null;
  previewUrl: string | null;
  changedFiles: ChangedFile[];
  commits: Commit[];
  chatBusy: boolean;
  canPublish: boolean;
  lastError: string | null;
  frameAllowed: boolean | null;
  device: 'desktop' | 'tablet' | 'mobile';
  published: boolean;
}

const state: State = {
  sessionId: null,
  projectName: null,
  status: null,
  error: null,
  previewUrl: null,
  changedFiles: [],
  commits: [],
  chatBusy: false,
  canPublish: false,
  lastError: null,
  frameAllowed: null,
  device: 'desktop',
  published: false,
};

const BOOTING = new Set(['starting', 'installing', 'restarting']);
const TERMINAL = new Set(['closed', 'published', 'expired', 'failed']);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dot = $('dot');
const title = $('title');
const statusEl = $('status');
const frame = $<HTMLIFrameElement>('frame');
const frameWrap = $('frameWrap');
const card = $('card');
const cardTitle = $('cardTitle');
const cardBody = $('cardBody');
const changesEl = $<HTMLUListElement>('changes');
const changesTitle = $('changesTitle');
const hint = $('hint');
const publishBtn = $<HTMLButtonElement>('publish');
const discardBtn = $<HTMLButtonElement>('discard');

const app = new McpAppBridge({ name: 'content-pilot-preview', version: '1.0.0' });

let loadedUrl: string | null = null;
let lastInteraction = Date.now();
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let lastSha: string | null = null;

const originMatches = (pattern: string, url: string) => {
  try {
    const target = new URL(url);
    const p = new URL(pattern.replace('*', 'wildcard-label'));
    if (p.protocol !== target.protocol) return false;
    if (p.host === target.host) return true;
    if (!pattern.includes('*')) return false;
    const suffix = p.host.replace('wildcard-label', '');
    return target.host.endsWith(suffix) && target.host.length > suffix.length;
  } catch {
    return false;
  }
};

const computeFrameAllowed = (): boolean | null => {
  const csp = app.getHostCapabilities()?.sandbox?.csp;
  if (!csp || !state.previewUrl) return null; // host didn't say — try and see
  return (csp.frameDomains ?? []).some((d) => originMatches(d, state.previewUrl!));
};

const applyTheme = () => applyHostTheme(app.getHostContext());

const cardUrl = $('cardUrl');
const copyBtn = $<HTMLButtonElement>('copy');

const showCard = (heading: string, body: string, isError = false, showUrl = false) => {
  frameWrap.classList.add('hidden');
  card.classList.remove('hidden');
  cardTitle.textContent = heading;
  cardBody.textContent = body;
  cardBody.className = isError ? 'err' : '';
  cardUrl.textContent = state.previewUrl ?? '';
  cardUrl.parentElement?.classList.toggle('hidden', !showUrl || !state.previewUrl);
};

const showFrame = () => {
  card.classList.add('hidden');
  frameWrap.classList.remove('hidden');
  if (state.previewUrl && loadedUrl !== state.previewUrl) {
    frame.src = state.previewUrl;
    loadedUrl = state.previewUrl;
  }
};

const render = () => {
  const s = state.status;
  title.textContent = state.projectName ? `${state.projectName} — live preview` : 'Live preview';
  dot.className = `dot ${s === 'ready' ? 'ready' : BOOTING.has(s ?? '') ? 'boot' : s && TERMINAL.has(s) ? 'err' : ''}`;
  statusEl.textContent = state.published
    ? 'published'
    : s === 'ready'
      ? state.chatBusy
        ? 'ready · hub chat editing…'
        : 'ready'
      : s ?? 'connecting…';
  frameWrap.className = `frame-wrap ${state.device === 'desktop' ? '' : state.device}`;
  document.querySelectorAll<HTMLButtonElement>('#devices button').forEach((b) => {
    b.classList.toggle('on', b.dataset.device === state.device);
  });

  if (state.published) {
    showCard('Published', 'Your changes are live. This preview session has ended.');
  } else if (s && TERMINAL.has(s)) {
    showCard('Preview ended', state.error || 'This preview session has ended. Ask to open the preview again.', Boolean(state.error));
  } else if (!s || BOOTING.has(s)) {
    showCard(
      s === 'installing' ? 'Installing dependencies…' : 'Starting the preview…',
      'The dev server is booting. This usually takes 10–60 seconds.'
    );
  } else if (s === 'paused') {
    showCard('Preview paused', 'The preview went idle. Ask to open it again to wake it up.');
  } else if (s === 'ready') {
    if (state.frameAllowed === false) {
      showCard(
        'Preview is ready',
        'This chat app is not allowed to embed websites, so open the preview in a new tab and keep it beside the chat: every change shows there within seconds.',
        false,
        true
      );
    } else {
      showFrame();
    }
  }

  const n = state.changedFiles.length;
  changesTitle.textContent = n ? `${n} unpublished change${n === 1 ? '' : 's'}` : 'No unpublished changes';
  changesEl.innerHTML = '';
  for (const file of state.changedFiles.slice(0, 50)) {
    const li = document.createElement('li');
    const st = document.createElement('span');
    st.className = `st ${file.status}`;
    st.textContent = file.status;
    const path = document.createElement('span');
    path.textContent = file.path;
    li.append(st, path);
    changesEl.append(li);
  }
  publishBtn.disabled = !state.canPublish || state.published;
  discardBtn.disabled = n === 0 || state.published || state.chatBusy;
  hint.textContent = state.lastError
    ? state.lastError
    : state.chatBusy
      ? 'A Client Hub chat edit is in progress.'
      : state.commits.length
        ? `Last change: ${state.commits[0].message}`
        : '';
  hint.className = `hint${state.lastError ? ' err' : ''}`;
};

const absorb = (sc: Record<string, unknown> | undefined, isError: boolean, text?: string) => {
  if (!sc) {
    if (isError && text) state.lastError = text;
    return;
  }
  if (typeof sc.sessionId === 'string') state.sessionId = sc.sessionId;
  if (typeof sc.projectName === 'string') state.projectName = sc.projectName;
  if (typeof sc.status === 'string') state.status = sc.status;
  if ('error' in sc) state.error = (sc.error as string | null) ?? null;
  if (typeof sc.previewUrl === 'string') state.previewUrl = sc.previewUrl;
  if (Array.isArray(sc.changedFiles)) {
    state.changedFiles = (sc.changedFiles as Array<string | ChangedFile>).map((f) =>
      typeof f === 'string' ? { path: f, status: 'M' } : f
    );
  }
  if (Array.isArray(sc.commits)) state.commits = sc.commits as Commit[];
  if (typeof sc.chatBusy === 'boolean') state.chatBusy = sc.chatBusy;
  if (typeof sc.canPublish === 'boolean') state.canPublish = sc.canPublish;
  if (sc.status === 'published' || sc.merged !== undefined) state.published = true;
  if (typeof sc.sha === 'string' && sc.sha && sc.sha !== lastSha) {
    lastSha = sc.sha;
    frameWrap.classList.remove('flash');
    void frameWrap.offsetWidth;
    frameWrap.classList.add('flash');
  }
  state.lastError = isError ? ((sc.error as string) ?? text ?? 'Something went wrong.') : null;
  if (state.frameAllowed === null) state.frameAllowed = computeFrameAllowed();
};

const pollDelay = () => (state.status === 'ready' ? 8000 : 3000);

const poll = async () => {
  pollTimer = null;
  if (!state.sessionId || state.published || (state.status && TERMINAL.has(state.status))) return;
  if (document.hidden) {
    schedulePoll(5000);
    return;
  }
  try {
    const heartbeat = Date.now() - lastInteraction < 15 * 60_000;
    const result = await app.callServerTool({
      name: 'app_preview_status',
      arguments: { sessionId: state.sessionId, heartbeat },
    });
    const text = result.content?.find((c) => c.type === 'text')?.text;
    absorb(result.structuredContent as Record<string, unknown> | undefined, Boolean(result.isError), text);
    render();
  } catch {
    // transient; keep polling
  }
  schedulePoll(pollDelay());
};

const schedulePoll = (ms: number) => {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => void poll(), ms);
};

const say = (text: string) => {
  lastInteraction = Date.now();
  void app.sendMessage({ role: 'user', content: [{ type: 'text', text }] }).catch(() => undefined);
};

// --- wiring ---------------------------------------------------------------

app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof args.sessionId === 'string') state.sessionId = args.sessionId;
  render();
};

app.ontoolresult = (result) => {
  const text = result.content?.find((c) => c.type === 'text')?.text;
  absorb(result.structuredContent as Record<string, unknown> | undefined, Boolean(result.isError), text);
  render();
  schedulePoll(1500);
};

app.onhostcontextchanged = () => {
  applyTheme();
  render();
};

$('open').onclick = () => {
  lastInteraction = Date.now();
  if (state.previewUrl) void app.openLink({ url: state.previewUrl }).catch(() => undefined);
};
$('cardOpen').onclick = () => $('open').click();
copyBtn.onclick = async () => {
  lastInteraction = Date.now();
  const url = state.previewUrl ?? '';
  try {
    await navigator.clipboard.writeText(url);
    copyBtn.textContent = 'Copied';
  } catch {
    // Clipboard is often blocked in the sandbox: select the text instead.
    const range = document.createRange();
    range.selectNodeContents(cardUrl);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    copyBtn.textContent = 'Select + copy';
  }
  setTimeout(() => (copyBtn.textContent = 'Copy link'), 1500);
};
$('full').onclick = () => {
  lastInteraction = Date.now();
  const modes = app.getHostContext()?.availableDisplayModes ?? [];
  const current = app.getHostContext()?.displayMode;
  const mode = current === 'fullscreen' ? 'inline' : 'fullscreen';
  if (modes.includes(mode)) void app.requestDisplayMode({ mode }).catch(() => undefined);
};
document.querySelectorAll<HTMLButtonElement>('#devices button').forEach((b) => {
  b.onclick = () => {
    lastInteraction = Date.now();
    state.device = (b.dataset.device as State['device']) ?? 'desktop';
    render();
  };
});
publishBtn.onclick = () => say('Publish my changes to the live site.');
discardBtn.onclick = () => say('Revert all my unpublished changes in the preview.');
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) schedulePoll(200);
});
window.addEventListener('message', (event) => {
  // The preview's analyzer overlay posts element-pick messages to its parent
  // (us). They are for the hub's canvas, not for this app: swallow them so
  // they never reach the MCP transport.
  if (event.source === frame.contentWindow) event.stopImmediatePropagation();
}, true);

// Hosts size the frame from this. Measure the content box, not the document:
// the document stretches to whatever height the host already gave us, which
// would feed back as an ever-growing frame.
const root = $('app');
const reportSize = () =>
  app.sendSizeChanged({ width: Math.ceil(root.scrollWidth), height: Math.ceil(root.getBoundingClientRect().height) });
new ResizeObserver(() => reportSize()).observe(root);

render();
void (async () => {
  try {
    await app.connect();
    applyTheme();
    const dm = app.getHostContext()?.availableDisplayModes ?? [];
    $('full').classList.toggle('hidden', !dm.includes('fullscreen'));
    state.frameAllowed = computeFrameAllowed();
    reportSize();
  } catch (error) {
    state.lastError = `Could not connect to the chat host: ${error instanceof Error ? error.message : String(error)}`;
  }
  render();
})();
