import { previewConfig } from '../../preview/config';

/**
 * MCP Apps wiring (spec `io.modelcontextprotocol/ui`, 2026-01-26) plus the
 * ChatGPT legacy aliases, so the same tool/resource metadata renders the
 * preview app in Claude.ai, Claude Desktop and ChatGPT.
 */
export const APP_RESOURCE_URI = 'ui://pilot/preview.html';
export const APP_MIME = 'text/html;profile=mcp-app';

/**
 * The preview origin pattern the app's iframe needs in `frameDomains`:
 * `https://{id}.alisamadii.dev` → `https://*.alisamadii.dev`.
 */
export const previewFrameDomain = (urlBase: string = previewConfig.urlBase): string => {
  try {
    const url = new URL(urlBase.replace('{id}', 'x-id-x'));
    return `${url.protocol}//${url.host.replace('x-id-x', '*')}`;
  } catch {
    return urlBase.replace('{id}', '*');
  }
};

export type UiVisibility = Array<'model' | 'app'>;

/** `_meta` for a tool whose result the preview app should render. */
export const uiToolMeta = (visibility: UiVisibility = ['model', 'app']) => ({
  ui: { resourceUri: APP_RESOURCE_URI, visibility },
  'openai/outputTemplate': APP_RESOURCE_URI,
  'openai/widgetAccessible': visibility.includes('app'),
  'openai/toolInvocation/invoking': 'Working on your live preview…',
  'openai/toolInvocation/invoked': 'Preview updated',
});

/** `_meta` for a tool only the app (not the model) may call. */
export const appOnlyMeta = () => ({
  ui: { visibility: ['app'] as UiVisibility },
  'openai/widgetAccessible': true,
  'openai/visibility': 'private',
});
