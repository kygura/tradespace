# Outpost daemon in a container. Build from the outpost directory:
#   docker build -f deploy/Dockerfile -t outpost .
#   docker run -d --name outpost -p 7070:7070 -p 8080:8080 -v outpost:/var/lib/outpost \
#     -e OUTPOST_TOKEN=$(openssl rand -hex 24) outpost
# For the docker driver (one container per server), mount the host socket:
#   -v /var/run/docker.sock:/var/run/docker.sock -e OUTPOST_DRIVER=docker
FROM oven/bun:1.4

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git curl tar gzip sqlite3 \
 && (apt-get install -y --no-install-recommends docker.io || true) \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/outpost
COPY package.json ./
RUN bun install --production || bun install
COPY src ./src

ENV OUTPOST_HOME=/var/lib/outpost \
    OUTPOST_API_HOST=0.0.0.0 \
    OUTPOST_API_PORT=7070 \
    OUTPOST_PROXY_PORT=8080
VOLUME /var/lib/outpost
EXPOSE 7070 8080
HEALTHCHECK --interval=30s --timeout=5s CMD curl -fsS http://127.0.0.1:7070/healthz || exit 1
CMD ["bun", "run", "src/daemon.ts"]
