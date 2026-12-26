# Everything needed to build and test
FROM node:26-slim AS dev
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json vitest.config.ts ./
COPY migrations ./migrations
COPY src ./src
COPY tests ./tests

FROM dev AS build
RUN npm run build && npm prune --omit=dev

# Only what the app needs to run
FROM node:26-slim AS app
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
USER node
CMD ["node", "dist/server.js"]
