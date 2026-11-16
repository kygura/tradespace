# The scan on a server: one small always-running process (src/scheduler.ts) that runs the scan at 09:13, 13:13, 17:13
# and 21:13 UTC. Build context is the repo root. See README, "Scan on the Hetzner box (Coolify)".
FROM oven/bun:1.4.3
WORKDIR /app
# The scanner has no runtime dependencies (bun install only brings dev types), so no install step.
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun src ./src
RUN mkdir -p state out && chown bun:bun state out
ENV NODE_ENV=production
USER bun
# Mount a persistent volume here: the scan's state (seen ideas, cooldowns) and the scheduler heartbeat live in it.
VOLUME ["/app/state"]
# No HTTP port. Healthy = the scheduler wrote its heartbeat in the last 3 minutes (it writes one at least every minute).
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
  CMD ["bun", "-e", "const f=require('fs');try{const b=JSON.parse(f.readFileSync('/app/state/scheduler.json','utf8')).beat;process.exit(Date.now()-Date.parse(b)<180000?0:1)}catch{process.exit(1)}"]
CMD ["bun", "src/scheduler.ts"]
