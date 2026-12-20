'use strict';
// All settings come from environment variables. Secrets are never written in code.
const os = require('os');

const required = ['DATABASE_URL', 'JWT_SECRET', 'WEBHOOK_SECRET', 'ADMIN_KEY'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error('Missing environment variables: ' + missing.join(', '));
  process.exit(1);
}
for (const k of ['JWT_SECRET', 'WEBHOOK_SECRET', 'ADMIN_KEY']) {
  if (process.env[k].length < 16) {
    console.error(k + ' is too short (use at least 16 characters).');
    process.exit(1);
  }
}

module.exports = {
  port: parseInt(process.env.PORT || '8080', 10),
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET,
  webhookSecret: process.env.WEBHOOK_SECRET,
  adminKey: process.env.ADMIN_KEY,
  demoMode: process.env.DEMO_MODE === 'true',
  podName: process.env.HOSTNAME || os.hostname(),
  maxAmountKobo: 100000000, // 1,000,000 naira per transaction
};
