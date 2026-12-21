FROM node:22-alpine AS frontend-build

WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY index.html tsconfig.json tsconfig.app.json vite.config.ts ./
COPY public ./public
COPY src ./src
ARG VITE_GOOGLE_CLIENT_ID=""
ARG VITE_API_ORIGIN=""
ARG VITE_PLAY_ORIGIN=""
ENV VITE_GOOGLE_CLIENT_ID=${VITE_GOOGLE_CLIENT_ID} \
    VITE_API_ORIGIN=${VITE_API_ORIGIN} \
    VITE_PLAY_ORIGIN=${VITE_PLAY_ORIGIN}
RUN pnpm build

FROM python:3.12-slim AS studio

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
RUN groupadd --system --gid 10001 yulya \
    && useradd --system --uid 10001 --gid yulya --no-create-home yulya \
    && mkdir -p /app/.local-data \
    && chown -R yulya:yulya /app
COPY requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=yulya:yulya backend ./backend
RUN rm -f ./backend/test_ai_comparison.py
COPY --from=frontend-build --chown=yulya:yulya /workspace/dist ./dist

USER yulya
EXPOSE 10000
CMD ["sh", "-c", "uvicorn backend.app:app --host 0.0.0.0 --port ${PORT:-10000} --proxy-headers --forwarded-allow-ips='*'"]
