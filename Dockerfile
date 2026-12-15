# Issue #20/#38: base image pinned by TAG *and* immutable digest. The digest is
# the manifest-list hash of node:22.24.0-alpine, so multi-arch pulls resolve
# per platform while staying byte-exact. Bump procedure: docs/RELEASE.md.
FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

ENV NODE_ENV=production \
    PORT=8097 \
    HOST=0.0.0.0 \
    NODEDECK_DATA_DIR=/data

WORKDIR /app

COPY --chown=node:node . .

# A fresh named volume inherits this ownership so the non-root process can persist history.
# Strip unused package managers (npm/corepack/yarn) from the runtime image to reduce attack surface.
RUN mkdir -p /data && chown node:node /data \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn* \
              /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

USER node

EXPOSE 8097

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8097/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
