// Zero-dependency HTTP compression (Brotli + Gzip), strong ETag / 304,
// pre-compressed static asset cache with content-hash `?v=` + ES importmap injection,
// and Z_SYNC_FLUSH compressed SSE writer.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const MIN_COMPRESS_BYTES = 512;

const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.map',
  '.svg',
  '.txt',
]);

/**
 * Negotiate best supported HTTP response encoding (`br` > `gzip` > `identity`),
 * honoring explicit `;q=0` rejections per RFC 9110.
 */
export function negotiateEncoding(acceptEncodingHeader, { allowBr = true, allowGzip = true } = {}) {
  const raw = String(acceptEncodingHeader || '').trim().toLowerCase();
  if (!raw) return 'identity';

  let brQ = 0;
  let brSeen = false;
  let gzipQ = 0;
  let gzipSeen = false;
  let starQ = 0;

  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';').map((s) => s.trim());
    const enc = segments[0];
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const m = segments[i].match(/^q=([0-9.]+)$/);
      if (m) {
        const parsed = Number.parseFloat(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (enc === 'br') {
      brQ = q;
      brSeen = true;
    } else if (enc === 'gzip' || enc === 'x-gzip') {
      gzipQ = gzipSeen ? Math.max(gzipQ, q) : q;
      gzipSeen = true;
    } else if (enc === '*') {
      starQ = q;
    }
  }

  const effBr = allowBr ? (brSeen ? brQ : starQ) : 0;
  const effGzip = allowGzip ? (gzipSeen ? gzipQ : starQ) : 0;

  // Prefer br when accepted at >= gzip weight (or equal default 1.0)
  if (effBr > 0 && effBr >= effGzip) return 'br';
  if (effGzip > 0) return 'gzip';
  if (effBr > 0) return 'br';
  return 'identity';
}

function normalizeEtagToken(tag) {
  return String(tag || '').trim().replace(/^W\//i, '');
}

/**
 * Match HTTP `If-None-Match` header against current `etag` (handles weak/strong tags,
 * comma-separated lists, and `*`).
 */
export function ifNoneMatchMatches(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const target = normalizeEtagToken(etag);
  if (!target) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === '*') return true;
  for (const part of raw.split(',')) {
    const tok = normalizeEtagToken(part);
    if (tok && tok === target) return true;
  }
  return false;
}

export function sha256Short(buf, len = 10) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, len);
}

/**
 * Pre-compress a Buffer into `{ raw, br, gz, etag, hash }`.
 */
export function buildCompressedEntry(rawBuf, { etag, brQuality = 4, gzipLevel = 6, minBytes = MIN_COMPRESS_BYTES } = {}) {
  const raw = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf), 'utf8');
  const hash = sha256Short(raw, 10);
  const resolvedEtag = etag || `"${hash}"`;

  let br = null;
  let gz = null;
  if (raw.length >= minBytes) {
    try {
      const compressedBr = zlib.brotliCompressSync(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: brQuality,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      });
      if (compressedBr.length < raw.length) br = compressedBr;
    } catch {
      br = null;
    }
    try {
      const compressedGz = zlib.gzipSync(raw, { level: gzipLevel });
      if (compressedGz.length < raw.length) gz = compressedGz;
    } catch {
      gz = null;
    }
  }

  return { raw, br, gz, hash, etag: resolvedEtag };
}

/**
 * Send a JSON (or pre-compressed JSON entry) response with ETag / 304 and br/gzip compression.
 */
export function sendCompressedJson(req, res, statusCode, payload, opts = {}) {
  const cacheControl = opts.cacheControl || 'no-store';
  const entry = opts.preCompressed || null;
  const etag = opts.etag || entry?.etag || null;

  if (etag && statusCode === 200 && ifNoneMatchMatches(req?.headers?.['if-none-match'], etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      Vary: 'Accept-Encoding',
    });
    res.end();
    return;
  }

  const enc = negotiateEncoding(req?.headers?.['accept-encoding']);
  let bodyBuf;
  let contentEncoding = null;

  if (entry) {
    if (enc === 'br' && entry.br) {
      bodyBuf = entry.br;
      contentEncoding = 'br';
    } else if (enc === 'gzip' && entry.gz) {
      bodyBuf = entry.gz;
      contentEncoding = 'gzip';
    } else {
      bodyBuf = entry.raw;
    }
  } else {
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    if (rawBuf.length >= MIN_COMPRESS_BYTES && enc === 'br') {
      const c = zlib.brotliCompressSync(rawBuf, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBuf.length,
        },
      });
      if (c.length < rawBuf.length) {
        bodyBuf = c;
        contentEncoding = 'br';
      } else {
        bodyBuf = rawBuf;
      }
    } else if (rawBuf.length >= MIN_COMPRESS_BYTES && enc === 'gzip') {
      const c = zlib.gzipSync(rawBuf, { level: 5 });
      if (c.length < rawBuf.length) {
        bodyBuf = c;
        contentEncoding = 'gzip';
      } else {
        bodyBuf = rawBuf;
      }
    } else {
      bodyBuf = rawBuf;
    }
  }

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
    Vary: 'Accept-Encoding',
    'Content-Length': bodyBuf.length,
  };
  if (etag) headers.ETag = etag;
  if (contentEncoding) headers['Content-Encoding'] = contentEncoding;

  res.writeHead(statusCode, headers);
  if (req?.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(bodyBuf);
}

/**
 * Create an SSE writer that negotiates gzip streaming with immediate Z_SYNC_FLUSH
 * (maintaining a persistent 32KB sliding dictionary across delta frames) when supported.
 */
export function createSseWriter(req, res, { allowGzip = true } = {}) {
  const url = new URL(req.url || '/', 'http://localhost');
  const disableCompress = url.searchParams.get('compress') === '0';
  const enc = (!disableCompress && allowGzip)
    ? negotiateEncoding(req.headers?.['accept-encoding'], { allowBr: false, allowGzip: true })
    : 'identity';
  const useGzip = enc === 'gzip';

  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    Vary: 'Accept-Encoding',
  };
  if (useGzip) {
    headers['Content-Encoding'] = 'gzip';
  }

  try {
    req.socket?.setNoDelay?.(true);
    res.socket?.setNoDelay?.(true);
  } catch {
    // Ignore socket tuning errors on mock sockets
  }

  res.writeHead(200, headers);

  let gz = null;
  let ended = false;

  if (useGzip) {
    gz = zlib.createGzip({ level: 5 });
    gz.on('error', () => {
      ended = true;
    });
    gz.pipe(res);
  }

  function write(chunk) {
    if (ended || res.writableEnded || res.destroyed) return false;
    try {
      if (gz) {
        gz.write(chunk);
        gz.flush(zlib.constants.Z_SYNC_FLUSH);
      } else {
        res.write(chunk);
      }
      return true;
    } catch {
      ended = true;
      return false;
    }
  }

  function sendEvent(eventName, data) {
    return write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function close() {
    if (ended) return;
    ended = true;
    try {
      if (gz) {
        gz.end();
      } else if (!res.writableEnded) {
        res.end();
      }
    } catch {
      // Ignore
    }
  }

  return {
    res,
    compressed: useGzip,
    write,
    sendEvent,
    close,
  };
}

/**
 * Create an in-memory pre-compressed static asset server with:
 * - mtimeMs + size invalidation
 * - Brotli (quality 6) & Gzip (level 6) pre-compression
 * - Strong ETag + 304 Not Modified
 * - Content-hash `?v=<hash>` + ES `<script type="importmap">` + `window.__ASSET_URLS` injection in `index.html`
 * - `Cache-Control: public, max-age=31536000, immutable` for `?v=<matchingHash>` assets
 */
export function createStaticAssetServer({ publicDir, mimeTypes = {} }) {
  const resolvedPublicDir = path.resolve(publicDir);
  const fileCache = new Map(); // fullPath -> { mtimeMs, size, hash, etag, raw, br, gz, contentType }
  let indexCache = null; // { fingerprint, entry, contentType }

  function loadFileEntry(fullPath) {
    let stat;
    try {
      stat = fs.statSync(fullPath);
      if (!stat.isFile()) return null;
    } catch {
      fileCache.delete(fullPath);
      return null;
    }

    const cached = fileCache.get(fullPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached;
    }

    const raw = fs.readFileSync(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = mimeTypes[ext] || 'application/octet-stream';
    const compressible = COMPRESSIBLE_EXTS.has(ext);
    const built = compressible
      ? buildCompressedEntry(raw, { brQuality: 6, gzipLevel: 6 })
      : { raw, br: null, gz: null, hash: sha256Short(raw, 10), etag: `"${sha256Short(raw, 10)}"` };

    const entry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      hash: built.hash,
      etag: built.etag,
      raw: built.raw,
      br: built.br,
      gz: built.gz,
      contentType,
    };
    fileCache.set(fullPath, entry);
    return entry;
  }

  function listRelativeAssets(subDir, extFilter) {
    const absDir = path.join(resolvedPublicDir, subDir);
    try {
      const names = fs.readdirSync(absDir).sort();
      const out = [];
      for (const name of names) {
        if (extFilter && !extFilter(name)) continue;
        const abs = path.join(absDir, name);
        const entry = loadFileEntry(abs);
        if (entry) {
          out.push({
            urlPath: `/${subDir}/${name}`,
            entry,
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  function loadTransformedIndex(indexFullPath) {
    const baseEntry = loadFileEntry(indexFullPath);
    if (!baseEntry) return null;

    const jsAssets = listRelativeAssets('js', (n) => n.endsWith('.js') || n.endsWith('.mjs'));
    const cssAssets = listRelativeAssets('css', (n) => n.endsWith('.css'));
    const xtermAssets = listRelativeAssets('vendor/xterm', (n) => n.endsWith('.js') || n.endsWith('.css'));

    const allAssets = [...jsAssets, ...cssAssets, ...xtermAssets];
    const hashByUrl = new Map(allAssets.map((a) => [a.urlPath, a.entry.hash]));
    const fingerprint = [
      `index:${baseEntry.hash}`,
      ...allAssets.map((a) => `${a.urlPath}:${a.entry.hash}`),
    ].join('|');

    if (indexCache && indexCache.fingerprint === fingerprint) {
      return indexCache;
    }

    let html = baseEntry.raw.toString('utf8');

    // Rewrite href/src for /css/*, /js/*, /vendor/* to include content-hash ?v=<hash>
    html = html.replace(
      /(href|src)=["'](\/(?:css|js|vendor)\/[^"'?#]+)(?:\?[^"']*)?["']/g,
      (full, attr, assetPath) => {
        const h = hashByUrl.get(assetPath);
        if (!h) return full;
        return `${attr}="${assetPath}?v=${h}"`;
      },
    );

    // Build ES module importmap so static & dynamic imports (`./api.js`, `./terminal.js`, etc.)
    // resolve directly to immutable content-hashed URLs.
    const importMap = {};
    for (const a of jsAssets) {
      importMap[a.urlPath] = `${a.urlPath}?v=${a.entry.hash}`;
    }

    const assetUrls = {};
    for (const a of xtermAssets) {
      assetUrls[a.urlPath] = `${a.urlPath}?v=${a.entry.hash}`;
    }

    const injectedParts = [];
    if (Object.keys(importMap).length > 0) {
      injectedParts.push(
        `<script type="importmap">${JSON.stringify({ imports: importMap })}</script>`,
      );
    }
    if (Object.keys(assetUrls).length > 0) {
      injectedParts.push(
        `<script>window.__ASSET_URLS=${JSON.stringify(assetUrls)};</script>`,
      );
    }

    if (injectedParts.length > 0) {
      const injection = `${injectedParts.join('\n  ')}\n`;
      if (html.includes('</head>')) {
        html = html.replace('</head>', `  ${injection}</head>`);
      } else {
        html = `${injection}${html}`;
      }
    }

    const built = buildCompressedEntry(Buffer.from(html, 'utf8'), { brQuality: 6, gzipLevel: 6 });
    indexCache = {
      fingerprint,
      entry: built,
      contentType: 'text/html; charset=utf-8',
    };
    return indexCache;
  }

  function serve(req, res, pathname, searchParams) {
    let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    try {
      relPath = decodeURIComponent(relPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const fullPath = path.resolve(resolvedPublicDir, relPath);
    if (fullPath !== resolvedPublicDir && !fullPath.startsWith(`${resolvedPublicDir}${path.sep}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    const isIndex = relPath === 'index.html';
    let entry;
    let contentType;
    let cacheControl;

    if (isIndex) {
      const idx = loadTransformedIndex(fullPath);
      if (!idx) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      entry = idx.entry;
      contentType = idx.contentType;
      cacheControl = 'no-cache';
    } else {
      const loaded = loadFileEntry(fullPath);
      if (!loaded) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      entry = loaded;
      contentType = loaded.contentType;
      const versionParam = searchParams?.get('v') || '';
      const isImmutableVersion = Boolean(versionParam && versionParam === loaded.hash);
      cacheControl = isImmutableVersion
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
    }

    if (ifNoneMatchMatches(req.headers?.['if-none-match'], entry.etag)) {
      res.writeHead(304, {
        ETag: entry.etag,
        'Cache-Control': cacheControl,
        Vary: 'Accept-Encoding',
      });
      res.end();
      return;
    }

    const enc = negotiateEncoding(req.headers?.['accept-encoding']);
    let bodyBuf = entry.raw;
    let contentEncoding = null;
    if (enc === 'br' && entry.br) {
      bodyBuf = entry.br;
      contentEncoding = 'br';
    } else if (enc === 'gzip' && entry.gz) {
      bodyBuf = entry.gz;
      contentEncoding = 'gzip';
    }

    const headers = {
      'Content-Type': contentType,
      'Content-Length': bodyBuf.length,
      'Cache-Control': cacheControl,
      ETag: entry.etag,
      Vary: 'Accept-Encoding',
    };
    if (contentEncoding) {
      headers['Content-Encoding'] = contentEncoding;
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(bodyBuf);
  }

  return {
    serve,
    loadFileEntry,
    clearCache() {
      fileCache.clear();
      indexCache = null;
    },
  };
}
