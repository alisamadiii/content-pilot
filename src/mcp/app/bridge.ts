/**
 * Minimal MCP Apps view bridge (spec `io.modelcontextprotocol/ui`,
 * 2026-01-26): JSON-RPC 2.0 over postMessage to the host (window.parent, or
 * the host's sandbox proxy, which relays). Replaces @modelcontextprotocol/
 * ext-apps' `App` + `PostMessageTransport` so the panel ships ~15 KB instead
 * of 520 KB (ext-apps bundles zod and the SDK). Only what the panel uses:
 *
 *   view → host  requests:      ui/initialize, tools/call, ui/message,
 *                               ui/open-link, ui/request-display-mode
 *   view → host  notifications: ui/notifications/initialized,
 *                               ui/notifications/size-changed
 *   host → view  notifications: ui/notifications/tool-input,
 *                               ui/notifications/tool-result,
 *                               ui/notifications/host-context-changed
 *   host → view  requests:      ping, ui/resource-teardown (answered empty)
 */
export const UI_PROTOCOL_VERSION = '2026-01-26';

type JsonRpcId = number | string;
type Message = {
  jsonrpc: '2.0';
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export interface HostCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
}
export interface HostCapabilities {
  openLinks?: object;
  serverTools?: object;
  message?: object;
  sandbox?: { csp?: HostCsp; permissions?: object };
  [key: string]: unknown;
}
export interface HostContext {
  theme?: 'light' | 'dark';
  displayMode?: 'inline' | 'fullscreen' | 'pip';
  availableDisplayModes?: Array<'inline' | 'fullscreen' | 'pip'>;
  styles?: { variables?: Record<string, string>; css?: { fonts?: string } };
  [key: string]: unknown;
}
export interface InitializeResult {
  protocolVersion: string;
  hostInfo?: { name: string; version: string };
  hostCapabilities?: HostCapabilities;
  hostContext?: HostContext;
}
export interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export class McpAppBridge {
  private nextId = 1;
  private pending = new Map<JsonRpcId, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private hostCapabilities: HostCapabilities | undefined;
  private hostContext: HostContext | undefined;
  private connected = false;

  ontoolinput: ((params: { arguments?: Record<string, unknown> }) => void) | null = null;
  ontoolresult: ((result: ToolResult) => void) | null = null;
  onhostcontextchanged: ((context: HostContext) => void) | null = null;

  constructor(private readonly appInfo: { name: string; version: string }) {
    window.addEventListener('message', this.onMessage);
  }

  getHostCapabilities() {
    return this.hostCapabilities;
  }
  getHostContext() {
    return this.hostContext;
  }

  /** ui/initialize → initialized. Rejects after `timeoutMs` when no host answers. */
  async connect(timeoutMs = 10_000): Promise<InitializeResult> {
    const result = (await this.request(
      'ui/initialize',
      { protocolVersion: UI_PROTOCOL_VERSION, appInfo: this.appInfo, appCapabilities: {} },
      timeoutMs
    )) as InitializeResult;
    this.hostCapabilities = result.hostCapabilities;
    this.hostContext = result.hostContext;
    this.connected = true;
    this.notify('ui/notifications/initialized', {});
    return result;
  }

  callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<ToolResult> {
    return this.request('tools/call', params) as Promise<ToolResult>;
  }

  sendMessage(params: { role: 'user'; content: Array<{ type: 'text'; text: string }> }) {
    return this.request('ui/message', params);
  }

  openLink(params: { url: string }) {
    return this.request('ui/open-link', params);
  }

  requestDisplayMode(params: { mode: 'inline' | 'fullscreen' | 'pip' }) {
    return this.request('ui/request-display-mode', params);
  }

  sendSizeChanged(params: { width?: number; height?: number }) {
    this.notify('ui/notifications/size-changed', params);
  }

  private post(message: Message) {
    window.parent.postMessage(message, '*');
  }

  private notify(method: string, params: unknown) {
    this.post({ jsonrpc: '2.0', method, params });
  }

  private request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.post({ jsonrpc: '2.0', id, method, params });
    });
  }

  private onMessage = (event: MessageEvent) => {
    // Only the embedding frame (host or its sandbox proxy) may drive the app;
    // the nested preview iframe posts its own messages, which are ignored.
    if (event.source !== window.parent) return;
    const message = event.data as Message | undefined;
    if (!message || message.jsonrpc !== '2.0') return;

    if (message.id !== undefined && message.id !== null && message.method === undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
      return;
    }

    if (message.method === undefined) return;
    const params = (message.params ?? {}) as Record<string, unknown>;
    switch (message.method) {
      case 'ui/notifications/tool-input':
        this.ontoolinput?.(params as { arguments?: Record<string, unknown> });
        break;
      case 'ui/notifications/tool-result':
        this.ontoolresult?.(params as ToolResult);
        break;
      case 'ui/notifications/host-context-changed':
        this.hostContext = { ...(this.hostContext ?? {}), ...(params as HostContext) };
        this.onhostcontextchanged?.(this.hostContext);
        break;
      case 'ping':
      case 'ui/resource-teardown':
        if (message.id !== undefined && message.id !== null) {
          this.post({ jsonrpc: '2.0', id: message.id, result: {} });
        }
        break;
      default:
        if (message.id !== undefined && message.id !== null) {
          this.post({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `Method not found: ${message.method}` },
          });
        }
    }
  };
}

/** Apply the host's theme + style variables to this document. */
export const applyHostTheme = (context: HostContext | undefined) => {
  if (!context) return;
  if (context.theme) document.documentElement.dataset.theme = context.theme;
  const variables = context.styles?.variables;
  if (variables) {
    for (const [name, value] of Object.entries(variables)) {
      if (name.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(name, value);
      }
    }
  }
};
