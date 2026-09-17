'use strict';
// Measures what the bridge adds to a request, against a local stand-in for the Authentik outpost.
// Run: npm run bench
const http = require('node:http');
const core = require('../authentik-session-core.js');

const N = Number(process.env.BENCH_REQUESTS || 2000);
const COOKIE = 'authentik_proxy_1a2b3c4d';
const UID = 'a'.repeat(64);

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function time(label, fn) {
  const samples = [];
  for (let i = 0; i < N; i += 1) {
    const start = process.hrtime.bigint();
    await fn(i);
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  return { label, p50: percentile(samples, 50), p99: percentile(samples, 99) };
}

(async () => {
  const outpost = http.createServer((req, res) => {
    res.writeHead(200, { 'X-authentik-uid': UID, 'X-authentik-email': 'owner@example.com', 'X-authentik-username': 'owner' });
    res.end();
  });
  await new Promise((resolve) => outpost.listen(0, '127.0.0.1', resolve));
  const config = core.readConfig({
    N8N_AUTHENTIK_OUTPOST_URL: `http://127.0.0.1:${outpost.address().port}`,
    N8N_EDITOR_BASE_URL: 'https://n8n.example.com/',
    N8N_AUTHENTIK_USERS: `${UID}=owner@example.com`,
    N8N_AUTHENTIK_COOKIE_NAME: COOKIE,
  });
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const user = { id: 'u1', email: 'owner@example.com', disabled: false, mfaEnabled: false };
  const middleware = core.buildMiddleware({
    config,
    logger,
    userRepository: { findOne: async () => user },
    authService: {
      authenticateUserByCookie: async () => user,
      issueCookie: (res) => res.setHeader('set-cookie', ['n8n-auth=t; Path=/']),
    },
  });
  const res = () => {
    const headers = {};
    return { getHeader: (k) => headers[k], setHeader: (k, v) => { headers[k] = v; } };
  };
  const run = (req) => middleware({ method: 'GET', path: '/', cookies: {}, ...req }, res(), () => {});

  const results = [
    await time('webhook request (skipped)', () => run({ originalUrl: '/webhook/x', headers: { cookie: `${COOKIE}=s` } })),
    await time('editor API call with an n8n session', () => run({ originalUrl: '/rest/workflows', headers: { cookie: `${COOKIE}=s`, accept: 'application/json' }, cookies: { 'n8n-auth': 't' } })),
    await time('sign-in: outpost check + session issued', (i) => run({ originalUrl: '/', headers: { cookie: `${COOKIE}=s${i}`, accept: 'text/html' } })),
  ];
  outpost.close();
  console.log(`requests per row: ${N}; outpost on loopback; Node ${process.version}; ${process.platform}/${process.arch}`);
  console.log('| Request | p50 (ms) | p99 (ms) |\n|---|---:|---:|');
  for (const r of results) console.log(`| ${r.label} | ${r.p50.toFixed(3)} | ${r.p99.toFixed(3)} |`);
})();
