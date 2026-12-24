# Build only from separate, administrator-reviewed contexts (see runner-deployment.md).
# BASE must be a pinned Debian Node image with /usr/bin/timeout.
ARG BASE
FROM $BASE AS dependencies
WORKDIR /opt/verification
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM dependencies AS application
COPY start.mjs ./
RUN ln -s /opt/verification/node_modules /node_modules
USER 65534:65534

FROM dependencies AS observer
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*
COPY scenarios.mjs cases.json ./
USER 65534:65534
