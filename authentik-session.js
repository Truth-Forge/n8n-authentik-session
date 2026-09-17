'use strict';
/**
 * n8n backend external hook: sign an allow-listed user into n8n from their
 * Authentik forward-auth session, so n8n opens directly after Authentik instead
 * of showing n8n's own sign-in page.
 *
 * Trust comes from Authentik, never from request headers: the browser's
 * Authentik proxy cookie is checked against the Authentik outpost's nginx
 * forward-auth endpoint, and only an allow-listed Authentik user id is mapped
 * to an n8n account. A forged X-authentik-* header grants nothing.
 *
 * Loaded through EXTERNAL_HOOK_FILES (docs.n8n.io, "External hooks").
 * This file must export only { n8n: { ready: [...] } }; n8n treats every
 * exported key as a hook group. Documentation: README.md
 */

const fs = require('node:fs');
const path = require('node:path');
const core = require('./authentik-session-core.js');

/** n8n's dist folder, from the running CLI (<root>/bin/n8n), resolving symlinks. */
function n8nDist() {
  const main = require.main && require.main.filename ? fs.realpathSync(require.main.filename) : '';
  const root = main ? path.dirname(path.dirname(main)) : '/usr/local/lib/node_modules/n8n';
  return path.join(root, 'dist');
}

function loadN8nServices() {
  const dist = n8nDist();
  const requireFromN8n = (id) => require(require.resolve(id, { paths: [dist] }));
  const { Container } = requireFromN8n('@n8n/di');
  const { Logger } = requireFromN8n('@n8n/backend-common');
  const { AuthService } = require(path.join(dist, 'auth', 'auth.service.js'));
  return { authService: Container.get(AuthService), logger: Container.get(Logger) };
}

module.exports = {
  n8n: {
    ready: [
      async function registerAuthentikSessionBridge(server) {
        await core.register({
          server,
          context: this,
          env: process.env,
          loadServices: loadN8nServices,
        });
      },
    ],
  },
};
