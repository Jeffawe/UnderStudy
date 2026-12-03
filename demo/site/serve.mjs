// Serves the store locally the way Vercel does: clean URLs, and the rewrites
// in vercel.json. `node demo/site/serve.mjs [port]` (default 4173).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const { rewrites } = JSON.parse(await readFile(join(root, 'vercel.json'), 'utf8'));
const routes = rewrites.map((r) => [new RegExp(`^${r.source.replace(/:[^/]+/g, '[^/]+')}$`), r.destination]);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

async function file(path) {
  const safe = normalize(path).replace(/^(\.\.[/\\])+/, '');
  try { return { body: await readFile(join(root, safe)), type: types[extname(safe)] ?? 'application/octet-stream' }; } catch { return undefined; }
}

const port = Number(process.argv[2] ?? process.env.PORT ?? 4173);
createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '') || '/';
  // With cleanUrls, Vercel serves /shop from shop.html and never /shop.html itself.
  let page = path.endsWith('.html') ? undefined : await file(path === '/' ? 'index.html' : extname(path) ? path : `${path}.html`);
  if (!page && !extname(path)) {
    const rewrite = routes.find(([re]) => re.test(path));
    if (rewrite) page = await file(`${rewrite[1]}.html`); // with cleanUrls, Vercel rewrites to the page's clean name
  }
  const status = page ? 200 : 404;
  page ??= await file('404.html');
  res.writeHead(status, { 'content-type': page.type }).end(page.body);
}).listen(port, () => console.log(`Small Goods on http://localhost:${port}`));
