# syntax=docker/dockerfile:1

# Debian 13 (trixie), not bookworm: Debian 12 is oldstable, and its security
# repo stopped covering the ffmpeg/libxml2/glib stack this image ships -- which
# is where every CRITICAL and nearly every HIGH in the trivy operator's scan of
# the deployed image came from, all without a fix backported. Trixie moves each
# of those packages a major version instead.
FROM node:26-trixie-slim AS deps
WORKDIR /app
# better-sqlite3 is a native addon. When no prebuild matches this platform and
# node version it falls back to node-gyp, which needs python3 and a toolchain --
# absent from the slim image, and the reason the first CI docker build failed.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci


FROM node:26-trixie-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The version baked into both bundles. CI passes the released version on a tag
# build and version+short-sha on a :main edge build, so two edge images are
# never the same "version". Unset (a local `docker build`) falls back to the
# package.json version read by the build itself.
ARG PODIUM_BUILD_VERSION=""
ENV NEXT_TELEMETRY_DISABLED=1 \
    PODIUM_BUILD_VERSION=${PODIUM_BUILD_VERSION}
RUN npm run build


FROM node:26-trixie-slim AS runtime-packages
WORKDIR /app

# ffmpeg is the one heavy dependency and is non-negotiable: ffprobe is the whole
# product. tini reaps the ffprobe children -- without it a timed-out probe can
# leave a zombie holding a provider slot for the life of the container. On trixie
# this is ffmpeg 7.1, two majors past bookworm's 5.1; the JSON output format is
# stable across the jump but is the first place to look if probes misbehave.
#
# npm ships in every node image and carries its own vendored dependencies
# (undici, brace-expansion, http-cache-semantics) that trivy attributes to the
# runtime image -- they are npm's, not the app's, which npm ci never installs.
# The standalone server and the healthcheck need only node, so npm (and its
# ~17M) goes in the same RUN. The deps and build stages keep theirs.
# Upgrade inherited packages (e.g. zlib1g, krb5, libzstd1, OpenSSL) alongside runtime
# dependencies: installing ffmpeg alone can leave already-satisfied,
# vulnerable dependencies untouched. The minimum checks enforce the Debian 13
# security fixes (including DSA-6684-1 for FFmpeg) while allowing newer revisions.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg tini zlib1g libzstd1 libssl3t64 openssl-provider-legacy \
    && apt-get upgrade -y --no-install-recommends \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' ffmpeg)" ge '7:7.1.6-0+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge '1:1.3.dfsg+really1.3.1-1+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libkrb5-3)" ge '1.21.3-5+deb13u2' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge '1.5.7+dfsg-1+deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libssl3t64)" ge '3.5.10-1~deb13u1' \
    && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' openssl-provider-legacy)" ge '3.5.10-1~deb13u1' \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx


FROM runtime-packages AS runtime

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PODIUM_DATA_DIR=/app/data \
    PORT=3456 \
    # Next's standalone server binds to $HOSTNAME. Left unset it inherits the
    # container hostname -- in k8s, the pod name -- and the kubelet's probe
    # against the pod IP is refused. Bind everything instead.
    HOSTNAME=0.0.0.0

# Next's standalone output ships only the production dependency closure, which
# keeps the ffmpeg layer as the dominant cost rather than node_modules.
# Next's tracing already places better-sqlite3 -- prebuilt .node binaries and
# all -- inside standalone/node_modules, so there is nothing to hand-copy.
# Doing so previously also referenced `bindings`, which better-sqlite3 v13 no
# longer depends on, and the COPY failed outright.
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# The entrypoint, bundled to plain CJS by esbuild. Next's standalone output
# carries no tsx and an empty node_modules/.bin, so a TypeScript entrypoint
# cannot be run from this image -- it has to arrive pre-compiled.
#
# It lands at the app root, not in dist/, because it `require`s Next's own
# ./server.js and that path has to resolve.
COPY --from=build /app/dist/entry.cjs ./entry.cjs

RUN useradd --uid 1001 --create-home --shell /usr/sbin/nologin podium \
    && mkdir -p /app/data && chown -R podium:podium /app/data

USER podium
VOLUME ["/app/data"]
EXPOSE 3456

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "entry.cjs"]

HEALTHCHECK --interval=30s --timeout=10s --start-period=25s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3456/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
