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

# Create required directories
RUN mkdir -p /app/sessions /app/tmp

# Set default environment variables
ENV NLP_MS_SESSION_DIR=/app/sessions
ENV NODE_ENV=production
ENV PORT=3456
ENV HOST=0.0.0.0

# Expose port for HTTP transport
EXPOSE 3456

# Default command to run nlp-ms-mcp
CMD ["nlp-ms-mcp"]
