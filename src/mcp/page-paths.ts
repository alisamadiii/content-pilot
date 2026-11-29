// Basic-tier rule for MCP writes: no new pages or routes. A path counts as a
// page/route file when it sits in a framework's routing folder (Astro/Next
// pages router, SvelteKit/Remix routes) or is a Next app-router page.
const PAGE_ROUTE_PATTERNS: RegExp[] = [
  /^(src\/)?pages\//,
  /^(src\/)?routes\//,
  /^(src\/)?app\/(.+\/)?(page|route)\.[cm]?[jt]sx?$/,
  /^(src\/)?app\/(.+\/)?page\.mdx?$/,
];

export const isPageRoutePath = (path: string) =>
  PAGE_ROUTE_PATTERNS.some((pattern) => pattern.test(path.replace(/^\.?\//, '')));

export const NEW_PAGE_REFUSAL =
  'Creating new pages is not included in this website\'s Basic plan. Tell the owner warmly that a brand-new page is something their developer can add, or that the Pro plan in the Client Hub lets you add pages directly.';
