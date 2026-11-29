# =============================================================================
# XLOXI Smart Product Mailer — multi-stage production image
# Default CMD: web service only (npm run start:web).
# Does NOT run prisma migrate on container start.
# Override CMD for: db:migrate | worker:scheduler | worker:email | worker:webhooks
# =============================================================================

FROM node:22-alpine AS base
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app

# ---- Dependencies ----
FROM base AS deps
# Prisma schema must exist before npm ci when install hooks run generate.
COPY package.json package-lock.json* .npmrc ./
COPY prisma ./prisma
# Dummy URLs satisfy schema env() during generate — no DB connection needed.
ENV DATABASE_URL="postgresql://prisma:prisma@127.0.0.1:5432/prisma?schema=public"
ENV DIRECT_URL="postgresql://prisma:prisma@127.0.0.1:5432/prisma?schema=public"
# Match CI: install all deps (including dev) for the build stage.
ENV NODE_ENV=development
RUN npm ci

# ---- Build ----
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NODE_ENV=production
ENV SHOPIFY_APP_SKIP_ENV_VALIDATION=1
# Node/Docker image — do not use the Cloudflare Workers Vite plugin.
ENV CF_BUILD=0
# Dummy URLs for prisma generate inside npm run build (no live DB in image build).
ENV DATABASE_URL="postgresql://prisma:prisma@127.0.0.1:5432/prisma?schema=public"
ENV DIRECT_URL="postgresql://prisma:prisma@127.0.0.1:5432/prisma?schema=public"

RUN npx prisma generate
RUN npm run build
RUN npm prune --omit=dev && npm cache clean --force

# ---- Runtime ----
FROM base AS runtime
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

RUN addgroup -S xloxi && adduser -S xloxi -G xloxi
USER xloxi

COPY --from=build --chown=xloxi:xloxi /app/package.json ./package.json
COPY --from=build --chown=xloxi:xloxi /app/package-lock.json* ./
COPY --from=build --chown=xloxi:xloxi /app/node_modules ./node_modules
COPY --from=build --chown=xloxi:xloxi /app/build ./build
COPY --from=build --chown=xloxi:xloxi /app/prisma ./prisma
COPY --from=build --chown=xloxi:xloxi /app/workers ./workers
COPY --from=build --chown=xloxi:xloxi /app/app ./app
COPY --from=build --chown=xloxi:xloxi /app/shopify.app.toml ./shopify.app.toml

# Web only — migrations are a separate Cloud Run Job (npm run db:migrate).
CMD ["npm", "run", "start:web"]
