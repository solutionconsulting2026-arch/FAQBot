# XYZ Bank demo site + FAQ chat bot
# Static site served by nginx (non-root) on port 8080, ready for Cloud Run or any container host.

FROM nginxinc/nginx-unprivileged:1.27-alpine

# nginx config template: ${PORT} is filled in from the environment when the container starts
COPY nginx.conf.template /etc/nginx/templates/default.conf.template

# Website, chat bot and assets (React bundle, embedded fonts)
COPY --chown=101:101 \
     index.html site.css fonts.css \
     FAQBot.js FAQBot.css \
     chat-launcher.js chat-launcher.css \
     react-19.2.4.min.js \
     /usr/share/nginx/html/

# Cloud Run sends traffic to $PORT (8080 by default)
ENV PORT=8080
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

# Runs as the unprivileged "nginx" user provided by the base image
USER 101
