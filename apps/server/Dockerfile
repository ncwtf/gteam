FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@8.15.0 --activate
WORKDIR /app

FROM base AS builder
COPY . .
# Install only the server and its workspace deps (incl. devDeps such as typescript)
RUN pnpm install --frozen-lockfile --filter "@gteam/server..."
RUN pnpm --filter "@gteam/server..." build
# Drop devDependencies for a lean runtime
RUN rm -rf node_modules apps/server/node_modules packages/shared/node_modules \
 && pnpm install --frozen-lockfile --prod --filter "@gteam/server..."

FROM base AS runner
ENV NODE_ENV=production
COPY --from=builder --chown=node:node /app ./
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

EXPOSE 3000 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/server/dist/index.js"]
