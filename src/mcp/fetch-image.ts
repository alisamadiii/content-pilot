import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { EXT_BY_MIME, sniffImage, type AttachmentMime } from '@/lib/uploads';

/** Originals from a chat (phone photos) are bigger than the hub's 1 MB shrunk uploads. */
export const MCP_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;

const v4ToInt = (ip: string) => ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
const inV4 = (ip: string, base: string, bits: number) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
};
const PRIVATE_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/** Loopback, private, link-local, CGNAT, multicast: never fetched (SSRF). */
export const isPrivateAddress = (ip: string): boolean => {
  const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]);
  if (isIP(ip) === 4) return PRIVATE_V4.some(([base, bits]) => inV4(ip, base, bits));
  const v6 = ip.toLowerCase();
  return (
    v6 === '::' ||
    v6 === '::1' ||
    v6.startsWith('fc') ||
    v6.startsWith('fd') ||
    v6.startsWith('fe8') ||
    v6.startsWith('fe9') ||
    v6.startsWith('fea') ||
    v6.startsWith('feb') ||
    v6.startsWith('ff')
  );
};

const checkUrl = async (raw: string): Promise<URL> => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('The image URL is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw new Error('The image URL must start with https://.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new Error('That image URL points to a private address and cannot be fetched.');
  }
  return url;
};

export type FetchedImage = { bytes: Uint8Array; mime: AttachmentMime; ext: string };

/** Type from magic bytes (never a declared mime); throws a user-facing reason for anything else. */
export const imageFromBytes = (bytes: Uint8Array): FetchedImage => {
  if (bytes.byteLength > MCP_IMAGE_MAX_BYTES) throw new Error('The image is larger than 10 MB. Use a smaller image.');
  const sniffed = sniffImage(bytes);
  if ('reject' in sniffed) {
    throw new Error(
      sniffed.reject === 'svg'
        ? 'SVG files are not supported. Use a JPG, PNG, WebP or GIF.'
        : sniffed.reject === 'heic'
          ? 'HEIC photos are not supported. Export the photo as JPG or PNG first.'
          : 'That file is not a JPG, PNG, WebP or GIF image.'
    );
  }
  return { bytes, mime: sniffed.mime, ext: EXT_BY_MIME[sniffed.mime] };
};

/**
 * Downloads an image for upload_image: https only, public addresses only
 * (re-checked on every redirect), capped at MCP_IMAGE_MAX_BYTES, and the type
 * comes from magic bytes, never the server's Content-Type.
 */
export const fetchImage = async (raw: string): Promise<FetchedImage> => {
  let url = await checkUrl(raw);
  let response: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      url = await checkUrl(new URL(location, url).toString());
      continue;
    }
    break;
  }
  if (!response || (response.status >= 300 && response.status < 400)) throw new Error('The image URL redirected too many times.');
  if (!response.ok || !response.body) throw new Error(`Could not download the image (HTTP ${response.status}).`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MCP_IMAGE_MAX_BYTES) throw new Error('The image is larger than 10 MB. Use a smaller image.');

  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MCP_IMAGE_MAX_BYTES) {
      await reader.cancel();
      throw new Error('The image is larger than 10 MB. Use a smaller image.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return imageFromBytes(bytes);
};

/** `path` with its extension matched to the real image type (`.jpeg` counts as `.jpg`). */
export const pathForImage = (path: string, ext: string): string => {
  const match = path.match(/^(.*?)(\.[A-Za-z0-9]+)?$/)!;
  const current = match[2]?.slice(1).toLowerCase().replace('jpeg', 'jpg');
  return current === ext ? path : `${match[1]}.${ext}`;
};
