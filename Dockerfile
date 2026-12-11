# Pinned exact base tag (issue #20): reproducible builds; bump deliberately via PR.
FROM node:22.14.0-alpine

ENV NODE_ENV=production \
    PORT=8097 \
    HOST=0.0.0.0 \
    NODEDECK_DATA_DIR=/data

WORKDIR /app

COPY --chown=node:node . .

# A fresh named volume inherits this ownership so the non-root process can persist history.
RUN mkdir -p /data && chown node:node /data

USER node

EXPOSE 8097

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8097/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
