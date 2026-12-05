FROM node:26.13.0-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv git curl ripgrep jq unzip zip pandoc poppler-utils fonts-noto-cjk ca-certificates bash build-essential libreoffice-writer libreoffice-impress libreoffice-calc tesseract-ocr tesseract-ocr-chi-sim ghostscript openssh-client rsync sshpass && rm -rf /var/lib/apt/lists/*
# Build from the repository root: docker build -t herald-worker:0.1.0 -f image/Dockerfile .
COPY --from=ghcr.io/astral-sh/uv:0.13.6 /uv /usr/local/bin/uv
COPY image/requirements.lock image/requirements.authoring.lock /opt/
RUN python3 -m venv /opt/python && /usr/local/bin/uv pip install --no-cache --python /opt/python/bin/python -r /opt/requirements.lock -r /opt/requirements.authoring.lock
WORKDIR /opt/worker
COPY image/package.json image/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY image/authoring.package.json /opt/authoring/package.json
COPY image/authoring.package-lock.json /opt/authoring/package-lock.json
RUN cd /opt/authoring && npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
# Skills: scripts/fetch-skills (third-party, pinned in skills/manifest.json) plus any of your own in skills/.
COPY skills ./skills
# Harness runners (harnesses/<id>/), the rules (prompts/index.mjs) and the profile (core/profile.mjs) are mounted at run
# time (/opt/worker/harnesses/<id>/, /opt/worker/prompts/, /opt/worker/core/); the copies here serve the image's helpers.
COPY core/profile.mjs image/prepare.mjs image/herald-tool.mjs ./
COPY prompts/*.mjs ./prompts/
RUN chmod -R a+rX /opt/worker/skills && chmod 755 /opt/worker/*.mjs && ln -s /opt/worker/herald-tool.mjs /usr/local/bin/herald-tool && groupadd -g 10001 herald && useradd -u 10001 -g 10001 -m herald && mkdir -p /mnt/skills && ln -s /opt/worker/skills /mnt/skills/public && ln -s /workspace /mnt/data
# Default zone of shells in the container; the runners take the configured one from the profile.
ARG TZ=UTC
ENV PATH="/opt/python/bin:/opt/worker/node_modules/.bin:${PATH}" TZ=${TZ} NODE_PATH=/opt/authoring/node_modules UV_CACHE_DIR=/tmp/uv-cache UV_PYTHON_INSTALL_DIR=/tmp/uv-python
USER 10001:10001
WORKDIR /workspace
ENTRYPOINT ["node"]
