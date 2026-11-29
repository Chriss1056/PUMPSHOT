FROM node:22-alpine
RUN apk add --no-cache openssl

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production
# Shopify sessions live here. Mount a volume on /app/data so they survive redeploys;
# without one, webhooks can't be processed until someone opens the app again.
ENV DATABASE_URL=file:/app/data/sessions.sqlite
RUN mkdir -p /app/data

COPY package.json package-lock.json* ./

RUN npm install --package-lock-only --ignore-scripts

RUN npm ci --omit=dev && npm cache clean --force
# Remove CLI packages since we don't need them in production by default.
# Remove this line if you want to run CLI commands in your container.
RUN npm remove @shopify/cli

COPY . .

RUN npm run build

# Healthy = server answers and the session database is usable (see app/routes/healthz.ts).
# The start period covers `prisma migrate deploy`, which runs before the server starts.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1

CMD ["npm", "run", "docker-start"]
