import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { minify } from 'terser';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const source = await readFile(resolve(root, 'src/inspector.js'), 'utf8');
const result = await minify(source, {
  ecma: 2018,
  compress: { passes: 2 },
  mangle: true,
  format: { comments: false, ascii_only: true }
});
if (!result.code) throw new Error('Minifier produced no code.');
// Explicit void guarantees that the bookmark URL cannot replace the document.
// Percent-encoding protects #, %, line breaks, and other URL metacharacters.
const bookmarklet = 'javascript:' + encodeURIComponent(`void function(){${result.code}}()`);
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const outputs = {
  'dist/webrtc-devtools.js': source,
  'dist/webrtc-devtools.min.js': result.code + '\n',
  'dist/webrtc-devtools.bookmarklet.txt': bookmarklet + '\n'
};
const sizes = Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, {
  bytes: Buffer.byteLength(value),
  sha256: createHash('sha256').update(value).digest('hex')
}]));
const template = await readFile(resolve(root, 'index.template.html'), 'utf8');
const replacements = {
  BOOKMARKLET_ATTR: escapeHtml(bookmarklet),
  BOOKMARKLET_TEXT: escapeHtml(bookmarklet),
  BOOKMARKLET_BYTES: Buffer.byteLength(bookmarklet).toLocaleString('en-US'),
  MINIFIED_BYTES: Buffer.byteLength(result.code).toLocaleString('en-US'),
  VERSION: escapeHtml(pkg.version)
};
outputs['index.html'] = template.replace(/\{\{([A-Z_]+)\}\}/g, (all, key) => {
  if (!(key in replacements)) throw new Error(`Unknown template key: ${key}`);
  return replacements[key];
});
outputs['dist/build-info.json'] = JSON.stringify({ version: pkg.version, files: sizes }, null, 2) + '\n';
await mkdir(resolve(root, 'dist'), { recursive: true });
for (const [name, contents] of Object.entries(outputs)) await writeFile(resolve(root, name), contents);
console.log(`Built WebRTC DevTools ${pkg.version}: ${Buffer.byteLength(result.code)} bytes minified; ${Buffer.byteLength(bookmarklet)} bytes in the bookmark URL.`);
