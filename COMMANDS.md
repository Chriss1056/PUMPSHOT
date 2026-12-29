# Deployment (Docker Compose)

## Release a new version (normal way)

On your PC, once the changes are on `master`:

```bash
git tag v1.5            # the tag is the version (with or without "v")
git push origin v1.5
```

1. GitHub runs CI on the tag (`.github/workflows/release.yml`: typecheck, lint, tests,
   build, Docker image health check).
2. If it passes, the `production` branch is moved to the tag. If not, nothing changes.
   Refused as well: tags that aren't on `master` and versions not newer than production.
3. Every Sunday at 00:10 UTC the server installs production's version if it's newer than
   the running one (`autoswitch.sh --production`, steps below). To install it right away:
   `./autoswitch.sh --production` on the server.
4. If the run summary on GitHub says **Shopify release needed**, also run the Shopify
   release below.

CI also runs on every push to `master` and weekly (Sunday 00:00 UTC) as a health check;
it doesn't deploy anything. GitHub switches the weekly run off after 60 days without
commits (public repo): re-enable it under Actions → CI.

### One-time server setup for the weekly deploy

```bash
cd PUMPSHOT/
sudo bash deploy/install-timer.sh            # installs the systemd timer
systemctl list-timers pumpshot-deploy.timer  # next run
journalctl -u pumpshot-deploy -n 100         # what the last runs did
sudo bash deploy/install-timer.sh --remove   # uninstall
```

The first run switches the server's checkout from `master` to the `production` branch.
It runs as the owner of the PUMPSHOT folder, who must be allowed to use Docker.

## Update by hand

```bash
cd PUMPSHOT/
./autoswitch.sh            # asks for the new version number, e.g. 1.4
./autoswitch.sh 1.4        # or pass it directly
```

What it does (`--production` the same, with the version from the release tag and
without questions):

1. `git pull` and builds the image `pumpshot:v1.4`.
2. Starts it as a test container on port 3001 and waits for it to be healthy
   (`/healthz` answers and the session database works). If it isn't, nothing is
   switched and the running version stays live.
3. Switches the live container (`docker compose`) to the new version and waits until
   it is healthy. If it isn't, it switches back to the previous version automatically.
4. Keeps the last 3 version images and removes older ones.

A version that fails step 2 or 3 goes on the skip list (`.autoswitch-skip`, one version per
line): the weekly deploy won't try it again. Release a newer version instead, or install it
by hand with `./autoswitch.sh 1.4` (by hand ignores the skip list).

## Roll back

```bash
./autoswitch.sh --rollback   # back to the version that ran before the last update
```

The version you rolled back from goes on the skip list, so Sunday's deploy doesn't install
it again. The next newer release is installed as usual.

Rolling back past the switch to expiring Shopify access tokens (see Notes) needs one extra
step: open the app once in Shopify admin right after the rollback.

## Shopify release (app settings in `shopify.app.toml` + order block)

Needed whenever `shopify.app.toml` or `extensions/` changed (the release run summary on
GitHub lists those changes). Run it on your PC, after the server update:

```bash
npx shopify app deploy --config shopify.app.toml --version "<version name>"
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
- Shopify access tokens expire after an hour and are renewed automatically (refresh token in
  the session database). On the first request after the update, the app swaps the old
  non-expiring token for an expiring one once (log line `[auth] ... expiring access token`).
  Older versions can't renew such a token: after a rollback to one of them, order webhooks
  fail (Shopify retries them) until the app is opened once in Shopify admin.
- Port 3001 must be free during an update (used for the health check).
- Requires Docker Compose v2 (`docker compose`, not `docker-compose`).
