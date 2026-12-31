FROM node:22-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    curl \
    fontconfig \
    fonts-inter \
    fonts-dejavu-core \
    fonts-liberation \
    ca-certificates \
  && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/fonts \
  && find /usr/share/fonts -type f \( -iname "*.ttf" -o -iname "*.otf" \) \( -iname "*inter*" -o -iname "*dejavusans*" -o -iname "*liberationsans*" \) -exec cp -n {} /app/fonts/ \; \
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

RUN cp -f /app/apps/worker/fonts/*.ttf /app/fonts/ 2>/dev/null || true \
  && fc-cache -fv /app/fonts \
  && fc-list | grep -qi "Inter" \
  && fc-list | grep -qi "Geist" \
  && fc-list | grep -qi "DejaVu Sans" \
  && fc-list | grep -qi "Liberation Sans" \
  && fc-list | grep -qi "Montserrat ExtraBold" \
  && fc-list | grep -qi "Poppins" \
  && fc-list | grep -qi "Anton" \
  && fc-list | grep -qi "Bebas Neue" \
  && fc-list | grep -qi "Bangers" \
  && fc-list | grep -qi "Luckiest Guy" \
  && pnpm --filter @clipstack/shared build \
  && pnpm --filter @clipstack/worker build

ENV NODE_ENV=production
ENV FONTS_DIR=/app/fonts

CMD ["node", "apps/worker/dist/index.js"]
