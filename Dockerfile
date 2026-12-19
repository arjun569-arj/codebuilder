# CodeForge server image: UI + API on one port, project commands run inside this container.
#
#   docker build -t codeforge .
#   docker run -d --name codeforge -p 8000:8000 -p 41000-41019:41000-41019 \
#     --env-file backend/.env -e CODEFORGE_TOKEN=<choose-a-long-secret> \
#     -e CODEFORGE_PREVIEW_HOST=<server-hostname> -v codeforge-data:/data codeforge
#
# Credentials come from --env-file / -e at run time; backend/.env is never copied into the image.

# ---------- UI build ----------
FROM node:22-bookworm-slim AS ui
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# ---------- runtime ----------
# Full (non-slim) Debian base: git, curl and a C toolchain for the projects the agents build.
FROM ghcr.io/astral-sh/uv:python3.13-bookworm

# Node.js for building and previewing JavaScript projects.
COPY --from=node:22-bookworm /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
 && apt-get update \
 && apt-get install -y --no-install-recommends ripgrep tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 1000 codeforge \
 && mkdir -p /data/workspaces && chown -R codeforge:codeforge /data

WORKDIR /app/backend
ENV UV_PROJECT_ENVIRONMENT=/opt/codeforge-venv UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
COPY backend/app ./app
COPY --from=ui /src/frontend/dist /app/frontend/dist

# Code intelligence: bake the tree-sitter grammars of common languages into the image, so codebases parse even
# on a server without internet. Any other language is downloaded on first use (cache stays writable).
ENV TREE_SITTER_LANGUAGE_PACK_CACHE_DIR=/opt/tree-sitter-grammars
RUN mkdir -p "$TREE_SITTER_LANGUAGE_PACK_CACHE_DIR" \
 && /opt/codeforge-venv/bin/python -c "import sys; from app.codeintel.parser import load_language as l; \
langs = 'python javascript typescript tsx java kotlin scala go rust c cpp csharp php ruby swift dart lua \
bash elixir haskell ocaml r julia perl zig vue svelte html css scss sql json yaml toml xml markdown hcl \
dockerfile make cmake groovy objc fsharp erlang clojure elm nim solidity powershell'.split(); \
missing = [x for x in langs if l(x) is None]; print('grammars:', len(langs) - len(missing), 'missing:', missing)" \
 && chown -R codeforge:codeforge "$TREE_SITTER_LANGUAGE_PACK_CACHE_DIR"

ENV CODEFORGE_UI_DIR=/app/frontend/dist \
    CODEFORGE_WORKSPACES=/data/workspaces \
    CODEFORGE_SANDBOX=local \
    CODEFORGE_ALLOWED_HOSTS=* \
    CODEFORGE_PREVIEW_BIND=0.0.0.0 \
    CODEFORGE_PREVIEW_PORTS=41000-41019 \
    PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1

USER codeforge
VOLUME ["/data"]
EXPOSE 8000 41000-41019
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=4)"

ENTRYPOINT ["tini", "--"]
CMD ["/opt/codeforge-venv/bin/uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
