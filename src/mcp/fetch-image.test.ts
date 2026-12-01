import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchImage, isPrivateAddress, pathForImage } from './fetch-image';

test('isPrivateAddress blocks loopback, private, link-local and mapped ranges (2026-12-01)', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('fetchImage refuses http and private hosts before any request (2026-12-01)', async () => {
  await assert.rejects(fetchImage('http://example.com/a.png'), /https/);
  await assert.rejects(fetchImage('https://127.0.0.1/a.png'), /private address/);
  await assert.rejects(fetchImage('https://[::1]/a.png'), /private address/);
  await assert.rejects(fetchImage('not a url'), /not a valid URL/);
});

test('pathForImage matches the extension to the real type (2026-12-01)', () => {
  assert.equal(pathForImage('src/assets/owners/josh.webp', 'webp'), 'src/assets/owners/josh.webp');
  assert.equal(pathForImage('src/assets/owners/josh.webp', 'jpg'), 'src/assets/owners/josh.jpg');
  assert.equal(pathForImage('public/team/a.JPEG', 'jpg'), 'public/team/a.JPEG');
  assert.equal(pathForImage('public/team/a', 'png'), 'public/team/a.png');
  assert.equal(pathForImage('public/v1.2/photo', 'png'), 'public/v1.2/photo.png');
});

test('imageFromBytes sniffs the real type and refuses non-images (2026-12-01)', async () => {
  const { imageFromBytes } = await import('./fetch-image');
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.deepEqual({ ...imageFromBytes(png), bytes: undefined }, { bytes: undefined, mime: 'image/png', ext: 'png' });
  assert.throws(() => imageFromBytes(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), /SVG|not a JPG/);
  assert.throws(() => imageFromBytes(new Uint8Array([1, 2, 3, 4])), /not a JPG/);
});
