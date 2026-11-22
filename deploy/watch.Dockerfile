# The radar watch (docs/radar-watch.md): one small always-running process that measures every 5 minutes and publishes
# to the radar-data branch. Build context is the repo root. Same image shape as scan.Dockerfile.
FROM oven/bun:1.4.3
WORKDIR /app
# No runtime dependencies (bun install only brings dev types), so no install step.
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun src ./src
RUN mkdir -p state && chown bun:bun state
ENV NODE_ENV=production
USER bun
# Optional volume: without one, state is read back from the radar-data branch at boot.
# Healthy = the loop wrote its heartbeat in the last 3 minutes (it writes one every 30 s between ticks).
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s --retries=3 \
  CMD ["bun", "-e", "const f=require('fs');try{const b=JSON.parse(f.readFileSync('/app/state/watch-heartbeat.json','utf8')).beat;process.exit(Date.now()-Date.parse(b)<180000?0:1)}catch{process.exit(1)}"]
CMD ["bun", "src/watch-cli.ts"]
