# Control Plane Server Image (Cloud Pi Agent)
FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime

# Install docker CLI (optional, enables SANDBOX_DRIVER=docker when docker.sock is mounted)
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git bash \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY web ./web

RUN mkdir -p /app/data/sandboxes /app/data/sessions

EXPOSE 8787
CMD ["node", "dist/index.js"]
