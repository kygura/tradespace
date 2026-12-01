# The radar watch (docs/radar-watch.md): one small always-on service that measures every 5 minutes, serves GET /healthz
# on $PORT (8080), writes a file to signals/ on main when a signal fires and wakes the "tradespace events" routine. Build context is the repo root. Plain container, env config
# only: runs the same on Fly.io, Railway, Coolify or any Docker host. Same image shape as scan.Dockerfile.
FROM oven/bun:1.4.3
WORKDIR /app
# No runtime dependencies (bun install only brings dev types), so no install step.
COPY --chown=bun:bun package.json tsconfig.json ./
COPY --chown=bun:bun src ./src
RUN mkdir -p state && chown bun:bun state
ENV NODE_ENV=production
# State lives in /app/state, a Fly volume (fly.toml [mounts]) so it survives deploys and restarts. A fresh volume is
# root-owned, so the container starts as root, hands the dir to bun and drops to bun (setpriv, from util-linux).
# Without a saved state the first tick only learns, so old edges don't fire again.
ENV PORT=8080
EXPOSE 8080
# Healthy = the loop wrote its heartbeat in the last 3 minutes (it writes one every 30 s between ticks). The platform's
# own HTTP check can use GET /healthz, which also fails when ticks go stale.
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s --retries=3 \
  CMD ["bun", "-e", "const f=require('fs');try{const b=JSON.parse(f.readFileSync('/app/state/watch-heartbeat.json','utf8')).beat;process.exit(Date.now()-Date.parse(b)<180000?0:1)}catch{process.exit(1)}"]
CMD ["sh", "-c", "chown bun:bun /app/state && exec setpriv --reuid=bun --regid=bun --init-groups bun src/watch-cli.ts"]
