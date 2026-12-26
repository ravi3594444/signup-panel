import zlib from 'node:zlib';

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|xml|x-javascript)|image\/svg\+xml)|\+(?:json|xml)\b/i;

const compCache = new Map(); // `${etag}:${encoding}` -> Buffer
let compCacheBytes = 0;
let compCacheHits = 0;
let compCacheMisses = 0;

const MAX_CACHE_ENTRY_BYTES = 512 * 1024;

export function compressionStats() {
  return {
    cache_hits: compCacheHits,
    cache_misses: compCacheMisses,
    cache_entries: compCache.size,
    cache_bytes: compCacheBytes,
  };
}

function cacheGet(key) {
  const buf = compCache.get(key);
  if (!buf) return null;
  // Refresh recency for LRU eviction.
  compCache.delete(key);
  compCache.set(key, buf);
  compCacheHits++;
  return buf;
}

function cacheSet(key, buf, { maxCacheBytes, maxCacheEntries }) {
  if (!buf || buf.length > MAX_CACHE_ENTRY_BYTES || buf.length > maxCacheBytes) return;
  if (compCache.has(key)) {
    const old = compCache.get(key);
    compCacheBytes -= old.length;
    compCache.delete(key);
  }
  while (compCache.size >= maxCacheEntries || compCacheBytes + buf.length > maxCacheBytes) {
    const oldestKey = compCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = compCache.get(oldestKey);
    compCacheBytes -= oldest ? oldest.length : 0;
    compCache.delete(oldestKey);
  }
  compCache.set(key, buf);
  compCacheBytes += buf.length;
}

function compressAsync(raw, encoding) {
  return new Promise((resolve, reject) => {
    if (encoding === 'br') {
      zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }, (err, out) => {
        if (err) reject(err);
        else resolve(out);
      });
    } else {
      zlib.gzip(raw, { level: 6 }, (err, out) => {
        if (err) reject(err);
        else resolve(out);
      });
    }
  });
}

function pickEncoding(acceptEncoding) {
  const raw = String(acceptEncoding || '').toLowerCase();
  if (!raw) return '';
  const items = raw.split(',').map((part) => {
    const [enc, ...params] = part.trim().split(';');
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    return { enc: enc.trim(), q: Number.isFinite(q) ? q : 0 };
  });
  const byName = new Map(items.map((x) => [x.enc, x.q]));
  const brQ = byName.get('br') ?? 0;
  const gzipQ = byName.get('gzip') ?? 0;
  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return '';
}

function isCompressible(res) {
  if (res.statusCode === 204 || res.statusCode === 304 || res.statusCode < 200) return false;
  if (res.getHeader('content-encoding')) return false;
  const cc = String(res.getHeader('cache-control') || '');
  if (/\bno-transform\b/i.test(cc)) return false;
  const ct = String(res.getHeader('content-type') || '');
  if (!ct || /^text\/event-stream\b/i.test(ct)) return false;
  return COMPRESSIBLE_RE.test(ct);
}

/**
 * Lightweight zero-dependency async response compression middleware using
 * Node's built-in brotli and gzip threadpool encoders with a bounded LRU cache
 * keyed by ETag + encoding. Preserves ETag / 304 handling and skips SSE
 * streams, already-encoded payloads, and bodies below `threshold` bytes.
 */
export function compressionMiddleware({
  threshold = 1024,
  maxCacheBytes = 4 * 1024 * 1024,
  maxCacheEntries = 64,
} = {}) {
  return function compress(req, res, next) {
    if (req.method === 'HEAD') return next();
    const encoding = pickEncoding(req.headers['accept-encoding']);
    if (!encoding) return next();

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let chunks = [];
    let totalBytes = 0;
    let passthrough = false;
    let decided = false;
    let ended = false;

    function flushPassthrough() {
      passthrough = true;
      for (const c of chunks) origWrite(c);
      chunks = [];
      totalBytes = 0;
    }

    function decide() {
      if (decided) return;
      decided = true;
      if (!isCompressible(res)) {
        passthrough = true;
        return;
      }
      res.vary('Accept-Encoding');
    }

    function toBuffer(chunk, enc) {
      if (chunk === undefined || chunk === null) return null;
      return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');
    }

    res.write = function write(chunk, enc, cb) {
      if (!decided) decide();
      if (passthrough) return origWrite(chunk, enc, cb);
      const buf = toBuffer(chunk, enc);
      if (buf && buf.length) {
        chunks.push(buf);
        totalBytes += buf.length;
        // Avoid buffering very large streaming bodies indefinitely.
        if (totalBytes > 4 * 1024 * 1024) {
          flushPassthrough();
        }
      }
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    };

    res.end = function end(chunk, enc, cb) {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
        enc = undefined;
      } else if (typeof enc === 'function') {
        cb = enc;
        enc = undefined;
      }
      if (ended) return res;
      ended = true;

      if (!decided) decide();
      if (passthrough) return origEnd(chunk, enc, cb);

      const tail = toBuffer(chunk, enc);
      if (tail && tail.length) {
        chunks.push(tail);
        totalBytes += tail.length;
      }

      if (totalBytes < threshold || !isCompressible(res)) {
        if (chunks.length) {
          const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
          chunks = [];
          return origEnd(raw, cb);
        }
        return origEnd(undefined, cb);
      }

      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      chunks = [];

      const etagHeader = res.getHeader('etag');
      const etag = etagHeader ? String(etagHeader) : '';
      const cacheKey = etag ? `${etag}:${encoding}` : '';

      if (cacheKey) {
        const cached = cacheGet(cacheKey);
        if (cached && cached.length < raw.length) {
          res.removeHeader('content-length');
          res.setHeader('Content-Encoding', encoding);
          res.setHeader('Content-Length', String(cached.length));
          return origEnd(cached, cb);
        }
      }

      compCacheMisses++;
      compressAsync(raw, encoding)
        .then((compressed) => {
          if (res.writableEnded || res.destroyed) return;
          if (compressed && compressed.length < raw.length) {
            if (cacheKey) cacheSet(cacheKey, compressed, { maxCacheBytes, maxCacheEntries });
            if (!res.headersSent) {
              res.removeHeader('content-length');
              res.setHeader('Content-Encoding', encoding);
              res.setHeader('Content-Length', String(compressed.length));
            }
            origEnd(compressed, cb);
          } else {
            origEnd(raw, cb);
          }
        })
        .catch(() => {
          if (res.writableEnded || res.destroyed) return;
          origEnd(raw, cb);
        });
      return res;
    };

    next();
  };
}

/** Baseline security headers for API responses and static assets. */
export function securityHeadersMiddleware() {
  return function securityHeaders(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  };
}

/** Reusable per-IP sliding-window rate limiter middleware. */
export function createRateLimiter({ windowMs = 60000, max = 60, message = 'Too many requests. Please slow down.' } = {}) {
  const buckets = new Map(); // ip -> epoch ms array
  return function rateLimit(req, res, next) {
    const now = Date.now();
    const cutoff = now - windowMs;
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const prev = buckets.get(ip) || [];
    const recent = prev.filter((t) => t > cutoff);
    recent.push(now);
    buckets.set(ip, recent);
    if (buckets.size > 2000) {
      for (const [k, list] of buckets) {
        if (!list.length || list[list.length - 1] <= cutoff) buckets.delete(k);
      }
    }
    if (recent.length > max) {
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({ error: message });
    }
    next();
  };
}
