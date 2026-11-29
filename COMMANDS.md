# Deployment (Docker Compose)

## Update to a new version

```bash
cd PUMPSHOT/
./autoswitch.sh            # asks for the new version number, e.g. 1.4
./autoswitch.sh 1.4        # or pass it directly
```

What it does:

1. `git pull` and builds the image `pumpshot:v1.4`.
2. Starts it as a test container on port 3001 and waits for it to be healthy
   (`/healthz` answers and the session database works). If it isn't, nothing is
   switched and the running version stays live.
3. Switches the live container (`docker compose`) to the new version and waits until
   it is healthy. If it isn't, it switches back to the previous version automatically.
4. Keeps the last 3 version images and removes older ones.

## Roll back

```bash
./autoswitch.sh --rollback   # back to the version that ran before the last update
```

## Everyday commands (in the PUMPSHOT folder)

```bash
docker compose ps            # status, including "healthy"
docker compose logs -f       # follow the app log
docker compose restart       # restart the running version
docker compose up -d         # start it again after `docker compose down`
docker image ls pumpshot     # available versions (current / previous / v…)
```

## Notes

- Secrets come from `.env` at runtime and are never copied into the image.
- The Shopify session database lives on the Docker volume `pumpshot-data`. It survives
  updates, rollbacks, `docker compose down` and even `docker compose down -v` (the volume is
  created by `autoswitch.sh`, outside Compose). Only `docker volume rm pumpshot-data` deletes it.
- Starting without `autoswitch.sh` on a fresh server: run `docker volume create pumpshot-data`
  once before `docker compose up -d`.
- First switch from the old `docker run` setup: the script removes the old `pumpshot`
  container itself. If `pumpshot-data` is new or empty, open the app once in Shopify admin
  so the session is created again.
- Port 3001 must be free during an update (used for the health check).
- Requires Docker Compose v2 (`docker compose`, not `docker-compose`).
