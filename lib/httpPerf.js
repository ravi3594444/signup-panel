import zlib from 'node:zlib';

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|xml|x-javascript)|image\/svg\+xml)|\+(?:json|xml)\b/i;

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
 * Lightweight zero-dependency response compression middleware using Node's
 * built-in brotli and gzip encoders. Preserves ETag / 304 handling and skips
 * SSE streams, already-encoded payloads, and bodies below `threshold` bytes.
 */
export function compressionMiddleware({ threshold = 1024 } = {}) {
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
      try {
        const compressed = encoding === 'br'
          ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
          : zlib.gzipSync(raw, { level: 6 });
        if (compressed.length < raw.length) {
          res.removeHeader('content-length');
          res.setHeader('Content-Encoding', encoding);
          res.setHeader('Content-Length', String(compressed.length));
          return origEnd(compressed, cb);
        }
      } catch {}
      return origEnd(raw, cb);
    };

    next();
  };
}
