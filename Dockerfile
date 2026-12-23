FROM node:20-bookworm-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY prisma ./prisma/
RUN ./node_modules/.bin/prisma generate

FROM node:20-bookworm-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl \
    ca-certificates \
    chromium \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV TZ=America/Sao_Paulo
ENV CHROMIUM_PATH=/usr/bin/chromium

WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY package*.json ./
COPY server.js ./
COPY config ./config
COPY controllers ./controllers
COPY middlewares ./middlewares
COPY prisma ./prisma
COPY public ./public
COPY routes ./routes
COPY services ./services
COPY views ./views

RUN mkdir -p /app/logs && chown -R node:node /app

USER node

EXPOSE 3000

CMD ["sh", "-c", "if [ -d prisma/migrations ]; then ./node_modules/.bin/prisma migrate deploy; else ./node_modules/.bin/prisma db push --skip-generate; fi && node server.js"]
