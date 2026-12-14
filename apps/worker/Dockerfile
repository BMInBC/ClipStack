FROM node:22-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    curl \
    fontconfig \
    fonts-inter \
    ca-certificates \
  && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/fonts \
  && cp -r /usr/share/fonts/truetype/inter/* /app/fonts/ 2>/dev/null || true \
  && fc-cache -fv \
  && ffmpeg -hide_banner -filters | grep -q " ass "

RUN corepack enable && corepack prepare pnpm@10.6.5 --activate

WORKDIR /app

COPY pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/worker/package.json apps/worker/

RUN pnpm install --filter @clipstack/worker... --no-frozen-lockfile

COPY packages/shared packages/shared
COPY apps/worker apps/worker

RUN pnpm --filter @clipstack/shared build \
  && pnpm --filter @clipstack/worker build

ENV NODE_ENV=production
ENV FONTS_DIR=/app/fonts

CMD ["node", "apps/worker/dist/index.js"]
