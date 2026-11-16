# The scan on Fly.io: the same scheduler as deploy/scan.Dockerfile (src/scheduler.ts, four UTC slots), built for a Fly
# Machine. Build context is the repo root. See README, "Scan on Fly.io".
FROM oven/bun:1.4.3
WORKDIR /app
# The scanner has no runtime dependencies (bun install only brings dev types), so no install step.
COPY package.json tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production
# Fly mounts the state volume at /app/state owned by root and does not copy the image's ownership onto it, so this
# image runs as root (the Machine runs nothing else). Fly ignores Docker HEALTHCHECK; the scheduler still writes its
# heartbeat to state/scheduler.json.
CMD ["bun", "src/scheduler.ts"]
