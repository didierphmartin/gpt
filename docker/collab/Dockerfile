# Workflow collaboration service. Standard library only, so no pip step.
FROM python:3.12-slim

RUN useradd --create-home --uid 1000 collab \
    && mkdir /data && chown collab:collab /data   # a new gpt-collab volume starts with this owner
WORKDIR /app
COPY docker/collab/main.py ./main.py
COPY docker/collab/collab ./collab

USER collab
ENV PYTHONUNBUFFERED=1
EXPOSE 8791
CMD ["python", "main.py"]
