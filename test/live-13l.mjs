import { run13l } from '../lib/adapters/thirteenl.js';

const res = await run13l({
  index: 1,
  inviteCode: process.argv[2] || '123456',
  proxy: null,
  log: (m) => console.log(m),
});
console.log('RESULT', JSON.stringify(res, null, 2));
process.exit(res.status === 'success' ? 0 : 1);
