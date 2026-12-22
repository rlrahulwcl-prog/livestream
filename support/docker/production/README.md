# Deploy Stream Live with Docker

These steps build and run Stream Live from this repository on a Linux server.
The general Docker guide is in [support/doc/docker.md](../../doc/docker.md), but it downloads the upstream PeerTube files and images:
follow this page instead to deploy this code.

## Requirements

* A Linux server (Ubuntu/Debian) with [Docker and Docker Compose](https://docs.docker.com/engine/install/)
* 2+ vCPU, 4GB+ RAM (the client build needs ~4GB, see [Small servers](#small-servers)), enough disk for videos
* A domain name pointing to the server
* Open ports: `80`, `443` and `1935` (RTMP, for lives)

## Install

```bash
git clone https://github.com/rlrahulwcl-prog/livestream.git
cd livestream/support/docker/production

# Configuration: replace every <...> placeholder
# Generate PEERTUBE_SECRET with `openssl rand -hex 32`
cp .env.example .env
nano .env
```

`.env` and `docker-volume/` (database, videos, certificates) are ignored by git: never commit them.

Get the first TLS certificate (replace `<MY DOMAIN>`):

```bash
mkdir -p docker-volume/certbot/conf
docker run -it --rm --name certbot -p 80:80 \
  -v "$(pwd)/docker-volume/certbot/conf:/etc/letsencrypt" \
  certbot/certbot certonly --standalone -d <MY DOMAIN>
```

Build and start:

```bash
docker compose up -d --build
```

The `root` admin password is printed in the logs at the first start:

```bash
docker compose logs peertube | grep -A1 root
```

Then log in, and enable lives in **Administration > Configuration > Live**.

## Update

```bash
git pull
docker compose up -d --build
```

## Small servers

Building on the server needs about 4GB of RAM. The `Docker` GitHub workflow builds the images on every push to `main`
and publishes them to the GitHub Container Registry. To use them, in `docker-compose.yml`:

* `peertube` service: set `image: ghcr.io/rlrahulwcl-prog/livestream:latest` and remove the `build` section
* `webserver` service: set `image: ghcr.io/rlrahulwcl-prog/livestream-webserver:latest` and remove the `build` section

Then `docker compose pull && docker compose up -d`.
If the repository is private, run `docker login ghcr.io` first with a GitHub token that has the `read:packages` scope.
