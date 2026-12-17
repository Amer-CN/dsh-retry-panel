# Security

## Reporting

If you believe this plugin has a security issue, please open a private report via
GitHub Security Advisories on
<https://github.com/Amer-CN/dsh-retry-panel/security/advisories/new>
or email the maintainer listed in `package.json`. Please do not open a public
issue for a vulnerability before it is triaged.

## Runtime boundary

- Host code lives in `lib/index.js` (with the pure version helpers in
  `lib/version-core.js`); browser code lives in `lib/client.js`.
- The plugin writes only DSH settings (`llm-pi-ai`, `llm-deepseek`, `auto-retry`)
  through the official settings service.
- The browser panel requests only same-origin routes:
  - `POST /api/auto-retry/apply`
  - `GET /api/auto-retry/catalog`
  - `GET /api/auto-retry/version`
- Every route declares WebServer `auth: 'required'` and additionally checks the
  admitted Peer's owner principal before touching settings, catalog or version
  requests. No legacy `connection.requestRejection()` shim is used.
- The Host reads the public GitHub tag list only when a user presses **Check for
  updates**, and only to report a version. It never downloads, executes, or
  installs anything from that response, and it keeps the result in memory only
  (6-hour cache, 30-minute retry after a failure).
- No model-provider calls, no reads of user files, credentials, cookies, or
  system secrets, no lifecycle scripts, no native artifacts. The only local file
  read is the plugin's own `package.json`, for its version.
- The bundle patch only inserts the plugin's own `auto-retry` entry and declares
  `network: true`, `storage: false`.

## Supply chain

`@deepseek-ai/schemastery` is pinned to `3.18.5` and committed with
`pnpm-lock.yaml`. The repository has no build step; `lib/*.js` is the published
artifact.
