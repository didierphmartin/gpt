# The Copilot bridge: an OpenAI-compatible endpoint backed by the person's own
# GitHub Copilot sign-in. Reached only over the compose network (copilot:8792).

# GitHub's Copilot CLI (Node), needed for `copilot login --device-code`.
FROM node:20-bookworm-slim AS cli
RUN npm install -g --prefix /opt/copilot-cli @github/copilot@1.0.125

FROM python:3.12-slim

COPY --from=cli /usr/local/bin/node /usr/local/bin/node
COPY --from=cli /opt/copilot-cli /opt/copilot-cli
RUN ln -s /opt/copilot-cli/bin/copilot /usr/local/bin/copilot

# The versions the bridge was tested with (the SDK venv).
RUN pip install --no-cache-dir microsoft-copilot-sdk==2.0.12 fastapi==0.168.0 uvicorn==0.56.0 certifi==2026.11.20

# The SDK downloads its runtime on first start. Do it now, into a fixed folder
# outside the /state volume, and point run time at the same folder.
ENV COPILOT_CLI_EXTRACT_DIR=/opt/copilot-runtime COPILOT_CLI=/usr/local/bin/copilot PYTHONUNBUFFERED=1
RUN python -m copilot download-runtime --in-process \
    && useradd --create-home --uid 1000 copilot \
    && mkdir /state \
    && chown -R copilot:copilot /state /opt/copilot-runtime

WORKDIR /app
COPY frontend/assets/py/copilot_bridge.py ./copilot_bridge.py

USER copilot
EXPOSE 8792
CMD ["python", "copilot_bridge.py", "--serve", "--host", "0.0.0.0", "--port", "8792", "--state", "/state", "--auth"]
# /health answers without a sign-in (signed_in false).
HEALTHCHECK --interval=5s --timeout=5s --retries=12 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8792/health', timeout=4)"]
