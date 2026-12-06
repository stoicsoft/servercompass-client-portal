# Server Compass client portal runtime

The runtime is split into an unprivileged public gateway and a private broker. Only the broker receives the Docker socket; its fixed API allowlist and dual-label scope checks are the authorization boundary. The broker collects metrics in the background and serves cached snapshots. The browser exchanges a capability from the URL fragment for a `__Host-` HttpOnly, Secure, SameSite session; fragments are removed before any request.

## Link scope

A link policy names one application through `targetStackRef` and `expectedProjectName`. Since 0.4.0 a policy may also carry `targets` — 1 to 50 entries of `{ stackRef, expectedProjectName, label }`, the first of which must repeat the legacy pair. Such a link is a *group link*: the broker validates the scope labels of every target before the policy becomes active (one failing target rejects the whole apply with HTTP 422 and `failedTargets`), and `/admin/health` advertises the capability as `features: ["multi_target"]`. The protocol version is unchanged; policies without `targets` behave exactly as before.

For a group link `GET /api/dashboard` returns `scope: "group"` with one summary row per application, each identified by an opaque `key` derived per link. `GET /api/dashboard?app=<key>`, `GET /api/logs?app=<key>`, and `POST /api/(restart|start|suspend)?app=<key>` address one application; logs and actions require the key. The public API still never accepts a stack, project, service, container, or Docker path identifier: a key that is malformed, belongs to another link, or is sent to a single-application link is answered with 404 and audited.

Production releases build both images for `linux/amd64` and `linux/arm64`, pin immutable digests in desktop runtime configuration, and must pass this repository's tests and security scan. The desktop feature remains disabled unless both image references are configured.
