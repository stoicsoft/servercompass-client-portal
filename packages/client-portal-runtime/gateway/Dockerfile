FROM node:22-bookworm-slim
# The base image can lag Debian security updates; take the fixed packages so the
# release scan gate (HIGH/CRITICAL with a fix available) reflects this image.
RUN apt-get update \n    && apt-get upgrade -y --no-install-recommends \n    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
COPY client-portal-runtime/gateway ./gateway
COPY client-portal-runtime/shared ./shared
ENV NODE_ENV=production PORT=4100
USER node
EXPOSE 4100
CMD ["node", "gateway/index.js"]
