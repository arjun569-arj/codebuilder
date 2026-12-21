# CodeForge server image: UI + API on one port. It runs NO user code itself: every project command runs in an
# isolated container on a separate sandbox engine. Start it with deploy/docker-compose.yml:
#
#   cd deploy && cp .env.example .env && docker compose up -d --build
#
# Credentials come from the environment at run time; backend/.env is never copied into the image.

# ---------- UI build ----------
FROM node:22-bookworm-slim AS ui
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# ---------- runtime ----------
FROM ghcr.io/astral-sh/uv:python3.13-bookworm

# Only the Docker client: projects are built and run on the sandbox engine, never in this container, so no
# language toolchains are installed here. git is used read-only (file lists, diffs).
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
RUN apt-get update \
 && apt-get install -y --no-install-recommends ripgrep tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 codeforge \
 && mkdir -p /data/workspaces /data/tmp && chown -R codeforge:codeforge /data

WORKDIR /app/backend
ENV UV_PROJECT_ENVIRONMENT=/opt/codeforge-venv UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY backend/app ./app
COPY --from=ui /src/frontend/dist /app/frontend/dist

ENV CODEFORGE_UI_DIR=/app/frontend/dist \
    CODEFORGE_WORKSPACES=/data/workspaces \
    CODEFORGE_HOSTED=1 \
    CODEFORGE_SANDBOX=container \
    CODEFORGE_ALLOWED_HOSTS=* \
    CODEFORGE_PREVIEW_PORTS=41000-41019 \
    TMPDIR=/data/tmp \
    PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1 \
    PYTHONDONTWRITEBYTECODE=1

USER codeforge
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=4)"

ENTRYPOINT ["tini", "--"]
CMD ["/opt/codeforge-venv/bin/uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
