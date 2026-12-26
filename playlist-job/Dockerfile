FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY tsconfig.json ./
COPY src/ ./src/
RUN ./node_modules/.bin/tsc -p tsconfig.json && ./node_modules/.bin/tsc-alias -p tsconfig.json
COPY playlist-job/cli.cjs playlist-job/job.cjs playlist-job/lx.cjs playlist-job/job.test.cjs ./playlist-job/
RUN npm prune --omit=dev --no-audit --no-fund --ignore-scripts
RUN --network=none node --test playlist-job/job.test.cjs

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/server/ ./server/
COPY playlist-job/cli.cjs playlist-job/job.cjs playlist-job/lx.cjs ./playlist-job/
USER node
ENTRYPOINT ["node", "playlist-job/cli.cjs", "--root", "/job"]
