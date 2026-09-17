# Security

Report a vulnerability privately through GitHub's **Report a vulnerability** button on
<https://github.com/Truth-Forge/n8n-authentik-session/security/advisories/new>. Please do not
open a public issue for a security problem.

Include the n8n and Authentik versions, your reverse-proxy configuration for the n8n host, and
the relevant n8n log lines (remove cookie values and tokens).

In scope: any way to obtain an n8n session without a live, allow-listed Authentik session, and
any way the hook can stop n8n from starting or serving.
