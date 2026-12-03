# The desk loop (docs/desk.md): one always-on process that watches the radar and the accounts, asks Claude when a wake
# warrants it, and turns decisions into order tickets (Breakout: signal queue -> phone; Propr: the API path, dry run by
# default). Build context is the repo root. Run exactly ONE of these per state volume: two loops send every ticket twice.
FROM oven/bun:1.4.3
WORKDIR /app
COPY --chown=bun:bun package.json bun.lock tsconfig.json ./
# Runtime dependencies: @anthropic-ai/sdk and zod.
RUN bun install --frozen-lockfile --production
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun radar ./radar
ENV NODE_ENV=production DESK_STATE_DIR=/data PORT=8080
RUN mkdir -p /data && chown bun:bun /data
VOLUME ["/data"]
EXPOSE 8080
USER bun
# GET / on PORT answers {"ok":true} (no account data).
CMD ["bun", "src/desk/cli.ts"]
