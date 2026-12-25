FROM node:22-slim AS build

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.start.json vite.config.ts drizzle.config.ts ./
COPY drizzle/ drizzle/
COPY src/ src/
RUN npm run build

FROM node:22-slim AS deps

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

FROM node:22-slim

# Hub runs on node alone; drop the bundled npm and its vulnerable dependencies.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules/ node_modules/
COPY --from=build /app/dist/ dist/
COPY --from=build /app/.output/ .output/
COPY --from=build /app/drizzle/ drizzle/

EXPOSE 3000
CMD ["node", "dist/index.js"]
