# Note: We use tag-only references (not SHA256 digests) to support multi-architecture builds.
# Docker Buildx automatically selects the correct architecture-specific image for each platform.
# Using SHA256 digests would pin to a single architecture and cause "exec format error" on other platforms.

# Stage 1: Builder - install npm package
FROM node:24-slim AS builder

# Optional corporate proxy CA (see .gitignore/.dockerignore): present only
# on machines behind a TLS-intercepting proxy (e.g. Netskope), where the
# npm install below otherwise fails against registry.npmjs.org with
# SELF_SIGNED_CERT_IN_CHAIN. Wildcard COPY is a no-op when the file is
# absent, and Node silently ignores NODE_EXTRA_CA_CERTS pointing at a
# nonexistent path, so this stays a no-op for everyone else. Mirrors the
# runtime corporateCa.* trust mechanism in charts/templates/deployment.yaml.
COPY corporate-ca.pem* /tmp/corporate-ca/
ENV NODE_EXTRA_CA_CERTS=/tmp/corporate-ca/corporate-ca.pem

# Copy and install pre-built nlp-ms package
# Package is built outside Docker (npm run build + npm pack)
# For local builds: prageethw-nlp-ms-*.tgz is created by build script
# For CI builds: same .tgz is used for both image and npm publish
COPY prageethw-nlp-ms-*.tgz /tmp/
RUN npm install -g /tmp/prageethw-nlp-ms-*.tgz

# Stage 2: Runtime - copy installed binaries and packages
FROM node:24-slim

# Install required packages:
# - ca-certificates: TLS verification (required for helm repo operations)
# - git: Required for user-prompts feature (git clone from user repositories)
RUN apt-get update && \
    apt-get install -y ca-certificates git && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Copy kubectl and helm binaries from official images (Renovate auto-updates these)
COPY --from=rancher/kubectl:v1.36.0 /bin/kubectl /usr/local/bin/kubectl
COPY --from=alpine/helm:4.1.4 /usr/bin/helm /usr/local/bin/helm

# Copy entire npm global installation from builder
COPY --from=builder /usr/local/lib/node_modules/@prageethw/nlp-ms /usr/local/lib/node_modules/@prageethw/nlp-ms

# Recreate the bin symlink (Docker COPY dereferences symlinks)
RUN ln -s /usr/local/lib/node_modules/@prageethw/nlp-ms/dist/mcp/server.js /usr/local/bin/nlp-ms-mcp

# Set working directory
WORKDIR /app

# Create the directories the server writes, and run as a non-root user (GitHub issue #425). The UID and GID are fixed
# and numeric, so Kubernetes can verify runAsNonRoot from the image alone, and charts/values.yaml (podSecurityContext)
# names the same ids. The user owns the three directories the server writes: /app/sessions (NLP_MS_SESSION_DIR; the
# server exits at startup if it cannot write there), and /app/tmp and /app/eval (the debug files and the evaluation
# datasets written when DEBUG_NLP_MS=true). The chart also mounts an emptyDir over each of them, because it makes the root
# filesystem read-only. The application under /usr/local/lib/node_modules stays owned by root, so this user cannot
# change its own code. One RUN, so the directories and their owner are one layer.
RUN mkdir -p /app/sessions /app/tmp /app/eval && \
    groupadd --system --gid 10001 nlp-ms && \
    useradd --system --no-log-init --uid 10001 --gid 10001 --create-home --home-dir /home/nlp-ms \
      --shell /usr/sbin/nologin nlp-ms && \
    chown nlp-ms:nlp-ms /app/sessions /app/tmp /app/eval

# Set default environment variables
ENV NLP_MS_SESSION_DIR=/app/sessions
ENV NODE_ENV=production
ENV PORT=3456
ENV HOST=0.0.0.0

# Expose port for HTTP transport
EXPOSE 3456

USER 10001:10001

# Default command to run nlp-ms-mcp
CMD ["nlp-ms-mcp"]
