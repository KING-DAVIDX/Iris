FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun skills ./skills
COPY --chown=bun:bun workspace ./workspace
COPY --chown=bun:bun iris.config.ts tsconfig.json ./
ENV IRIS_DATA_DIR=/app/data IRIS_WORKSPACE_DIR=/app/workspace
RUN mkdir -p /app/data /app/workspace && chown -R bun:bun /app/data /app/workspace
VOLUME ["/app/data"]
# Run as the unprivileged bun user, never root. If you bind-mount ./data or
# ./workspace from the host, make sure those folders are writable by it.
USER bun
CMD ["bun", "run", "src/main.ts"]
