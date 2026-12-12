# syntax=docker/dockerfile:1
# Multi-stage build optimized for build speed and a lean production image.

ARG UV_IMAGE=ghcr.io/astral-sh/uv:python3.13-bookworm-slim

# ---------------------------------------------------------------------------
# base: shared settings for every stage
# ---------------------------------------------------------------------------
FROM ${UV_IMAGE} AS base
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy

# ---------------------------------------------------------------------------
# deps: install ONLY production dependencies, exactly once.
# This stage is the source of truth for the production site-packages, so it
# is never polluted by test/lint tooling.
# ---------------------------------------------------------------------------
FROM base AS deps
COPY requirements.txt ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv pip install -r requirements.txt --system

# ---------------------------------------------------------------------------
# tester: add test dependencies and run the suite. Throwaway stage - nothing
# from here lands in the production image except a "tests passed" marker,
# which forces the production stage to depend on a green test run.
# ---------------------------------------------------------------------------
FROM deps AS tester
COPY requirements-test.txt ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv pip install -r requirements-test.txt --system
COPY . .
RUN pytest tests && touch /tmp/tests-passed

# ---------------------------------------------------------------------------
# geoip: DB-IP's free country and ASN databases, for the access log's
# geolocation (access_log.py). CC BY 4.0: credit "IP geolocation by DB-IP"
# (https://db-ip.com) wherever results are shown. Published monthly, so take
# this month's and fall back to last month's while the new one is not out; a
# build where neither downloads still succeeds and the geo columns stay NULL.
# The slim base has no curl, so the download is Python.
# ---------------------------------------------------------------------------
FROM base AS geoip
RUN mkdir -p /geoip && python - <<'EOF'
import datetime, gzip, urllib.request
today = datetime.date.today().replace(day=1)
months = [today, (today - datetime.timedelta(days=1)).replace(day=1)]
for db in ("country", "asn"):
    for month in months:
        url = f"https://download.db-ip.com/free/dbip-{db}-lite-{month:%Y-%m}.mmdb.gz"
        try:
            # urllib's default User-Agent is refused (403); curl's is not.
            request = urllib.request.Request(url, headers={"User-Agent": "curl/8.5.0"})
            data = urllib.request.urlopen(request, timeout=120).read()
        except Exception as exc:
            print(f"geoip: {db} {month:%Y-%m} unavailable ({exc})")
            continue
        open(f"/geoip/dbip-{db}-lite.mmdb", "wb").write(gzip.decompress(data))
        print(f"geoip: {db} {month:%Y-%m}")
        break
EOF

# ---------------------------------------------------------------------------
# production: lean runtime image with prod-only dependencies.
# ---------------------------------------------------------------------------
FROM base AS production

# Non-root user. -m creates /home/appuser so gunicorn's control server has a
# writable HOME (without it, startup logs "Permission denied: '/home/appuser'").
RUN groupadd -r appuser \
    && useradd -r -g appuser -m -d /home/appuser appuser

ENV IN_DOCKER_IMAGE=1 \
    PYTHONPATH=. \
    PYTHONUNBUFFERED=1 \
    PORT=8080 \
    HOST=0.0.0.0

# Concurrency model. Every request is CPU-bound Python, so one worker process
# saturates one core; match WEB_CONCURRENCY (gunicorn's worker count) to the
# machine's vCPUs (fly.toml: 2). Inside each worker, studio_endpoints runs
# requests on TRILOGY_WORKER_THREADS threads and lets up to
# TRILOGY_MAX_QUEUED_REQUESTS more wait; beyond that it answers 503 at once
# instead of queueing without bound. There is no per-request deadline: an
# accepted request runs to completion (see the request gate in
# studio_endpoints.py for why a 504 that cannot stop the work only doubles it).
ENV WEB_CONCURRENCY=2 \
    TRILOGY_WORKER_THREADS=2 \
    TRILOGY_MAX_QUEUED_REQUESTS=64

# Production dependencies from the clean `deps` stage.
COPY --from=deps /usr/local/lib/python3.13/site-packages /usr/local/lib/python3.13/site-packages
COPY --from=deps /usr/local/bin /usr/local/bin

# Build barrier: this fails the build unless `tester` ran pytest successfully.
COPY --from=tester /tmp/tests-passed /tmp/tests-passed

# Geolocation for the access log (off unless ACCESS_LOG is set; fly.toml).
COPY --from=geoip /geoip /app/geoip
ENV GEOIP_COUNTRY_DB=/app/geoip/dbip-country-lite.mmdb     GEOIP_ASN_DB=/app/geoip/dbip-asn-lite.mmdb

# Application code (only the root *.py modules are needed at runtime).
COPY *.py ./
RUN chown -R appuser:appuser /app

# The container starts as root and drop_privileges.py runs the server as
# appuser: on Fly the access log needs the Machine's API socket, which is
# mounted root-only and has to be handed over first.
ENTRYPOINT ["python", "drop_privileges.py"]
EXPOSE 8080

# curl is not present in the slim base image, so probe with the bundled
# Python interpreter instead. urlopen() raises on any non-2xx response.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8080/health').read()" || exit 1

# exec form for correct signal handling; --preload imports the app once in the
# master process so the heavy trilogy import is not repeated per worker.
# Worker count comes from WEB_CONCURRENCY above. --timeout is the heartbeat
# grace: the uvicorn worker pings the arbiter from its event loop every
# timeout/2 seconds and is SIGABRT'd (dropping every in-flight request as a
# 502) if it misses the window, so this must comfortably exceed any event-loop
# stall the request gate can't prevent. --max-requests recycles workers to
# bound long-run memory growth.
CMD ["gunicorn", "main:app", "-k", "uvicorn.workers.UvicornWorker", "-b", "0.0.0.0:8080", "--preload", "--timeout", "120", "--graceful-timeout", "30", "--max-requests", "2000", "--max-requests-jitter", "200"]
