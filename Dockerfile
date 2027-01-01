FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
COPY skills ./skills
COPY workspace ./workspace
COPY iris.config.ts tsconfig.json ./
ENV IRIS_DATA_DIR=/app/data IRIS_WORKSPACE_DIR=/app/workspace
VOLUME ["/app/data"]
CMD ["bun", "run", "src/main.ts"]
