/**
 * Live 13L registration through the configured residential proxy (ScrapeOps or Decodo).
 * Loads credentials from ENV_FILE (default: C:/Users/Roman/Downloads/.env) when the
 * provider env vars are not already set. Never prints secrets.
 */
import fs from 'node:fs';

const envFile = process.env.ENV_FILE || 'C:/Users/Roman/Downloads/.env';
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const val = m[2].trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[m[1]]) process.env[m[1]] = val;
  }
}

const { proxySummary, buildProxy, newSessionId } = await import('../lib/proxy.js');
const { run13l } = await import('../lib/adapters/thirteenl.js');

const summary = proxySummary();
console.log('proxy:', JSON.stringify(summary));
const session = newSessionId();
const proxy = buildProxy(session);
if (!proxy) { console.error('No proxy configured'); process.exit(2); }
console.log('session:', session, 'username:', proxy.username, 'server:', proxy.server);

const res = await run13l({
  index: 1,
  inviteCode: process.argv[2] || '123456',
  proxy,
  log: (m) => console.log(m),
});
console.log('RESULT', JSON.stringify({ status: res.status, phone: res.phone, password: res.password, ip: res.ip, uid: res.uid, nickname: res.nickname, message: res.message, duration_ms: res.duration_ms }));
process.exit(res.status === 'success' ? 0 : 1);
