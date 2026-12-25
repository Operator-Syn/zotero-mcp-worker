# The self-hosted Eisora MCP server. Build from the repository root:
#   docker build -f apps/selfhost/Dockerfile -t eisora-mcp .
#
# Two stages, both on the same pinned Bun version. The build stage installs only this workspace's dependency graph from
# the one root lockfile and skips the six hosted workspaces, which `.dockerignore` keeps out of the context anyway; the
# runtime stage copies only `apps/selfhost`, `packages/mcp-core` and the root `LICENSE`. `tests/image.test.ts` holds
# that shape, and `.github/workflows/images.yml` greps the built image for any hosted path.

# The pinned Bun version matches `packageManager` in the root `package.json` deliberately: bump both together.
FROM oven/bun:1.5.0-slim AS install

WORKDIR /repo

# Root manifest, single lockfile, the bun patches the lockfile applies and the two workspace manifests are all
# `bun install --frozen-lockfile` needs. Bun reports the other five workspaces in the lockfile as absent and installs
# nothing for them. `patches/` is the fix on the shared OAuth provider (reuse of a rotated refresh token revokes the
# grant): without it `bun install` refuses the patched dependency, and the server carries the same provider.
COPY package.json bun.lock ./
COPY patches patches
COPY packages/mcp-core/package.json packages/mcp-core/package.json
COPY apps/selfhost/package.json apps/selfhost/package.json

# Production dependencies only: the server has no runtime dependency beyond the workspace link to the MCP core.
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.5.0-slim AS runtime

# The base image's own unprivileged user (uid 1000); the server needs nothing root can do.
WORKDIR /app/apps/selfhost

# Only the server, the MCP core and the AGPL license text enter the runtime stage. The hosted apps (`apps/mcp`,
# `apps/auth`, `apps/dashboard`, `apps/landing`) and `packages/core` are neither copied nor reachable from here.
COPY --from=install --chown=bun:bun /repo/node_modules /app/node_modules
COPY --chown=bun:bun packages/mcp-core/package.json /app/packages/mcp-core/package.json
COPY --chown=bun:bun packages/mcp-core/src /app/packages/mcp-core/src
COPY --chown=bun:bun apps/selfhost/package.json /app/apps/selfhost/package.json
COPY --chown=bun:bun apps/selfhost/src /app/apps/selfhost/src
COPY --chown=bun:bun LICENSE /app/LICENSE

# Container defaults: listen on all interfaces because the port is published, keep PDF copies on the volume, leave
# Zotero writes off. Every one of them can be changed by the operator through the environment.
ENV BIND_ADDRESS=0.0.0.0 \
    PORT=8765 \
    STORE_DIR=/data \
    ZOTERO_WRITE_ENABLED=false

# The store must be writable by the unprivileged user, including when Docker seeds a fresh named volume from here.
RUN mkdir -p /data && chown bun:bun /data

VOLUME ["/data"]
EXPOSE 8765

# The server answers GET /health with {"ok":true} without a credential, loopback included. Probe it with Bun itself:
# the slim image ships neither curl nor wget. `PORT` is read so an operator's port change is followed.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT ?? '8765') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

USER bun
# The package's own `start` script (`bun src/index.ts`), from the working directory above.
CMD ["bun", "run", "start"]
