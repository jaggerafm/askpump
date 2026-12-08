# Hosting askpump on a server

How the public copy at <https://askpump.com/> is hosted: one Ubuntu server, nginx in front, the app
as a systemd service. Paths and names below are the ones these files use; `<server>` is your
server's address.

First-time setup, as root on the server: Node 22 at `/opt/node22`, a system user `askpumpweb`,
the directories `/opt/askpump-launch/releases` and `/var/lib/askpump-launch/media` (owned by
`askpumpweb`), `askpump-launch.service` in `/etc/systemd/system`, `askpump-keys` in
`/usr/local/sbin`, a root-only `/etc/askpump-launch.env` (see `.env.local.example`), and an nginx
server block for your domain with TLS and the `location /` from `nginx-location.conf`.

| What        | Where                                                                                   |
| ----------- | --------------------------------------------------------------------------------------- |
| App         | `/opt/askpump-launch/current` -> `/opt/askpump-launch/releases/<timestamp>`             |
| Service     | `askpump-launch.service`, user `askpumpweb`, `next start` on `127.0.0.1:3427`           |
| Settings    | `/etc/askpump-launch.env` (root-only): `RPC_URL`, `PRIORITY_FEE_SOL`, `MEDIA_DIR`, `PUBLIC_URL`, optional `PINATA_JWT` |
| Coin images | `/var/lib/askpump-launch/media`, served at `PUBLIC_URL/m/<name>`             |
| Nginx       | `/etc/nginx/sites-available/askpump-domain-tls.conf` (the `askpump.com` server block)   |
| Rate limits | `/etc/nginx/conf.d/askpump-launch-limits.conf`, plus per-visitor limits in `lib/limit.ts` |

## Deploy

```
echo root@<server> > deploy/.host    # once; the file is not committed
bash deploy/deploy.sh
```

Uploads the source, runs `npm ci` and `npm run build` on the server in a new release directory,
switches `current` and restarts the service. The last five releases are kept.

## Coin images

No storage account is needed. A coin's image and metadata JSON are written to
`/var/lib/askpump-launch/media` (`MEDIA_DIR`) and the coin's on-chain link points at
`PUBLIC_URL/m/<name>.json`. Consequences:

- **Keep that directory for good.** If it is lost, or the site stops serving it, every coin
  launched from here loses its image and description wherever they are not already cached. Copy it
  along if the site moves, and keep an off-server copy.
- It is capped at 20 GB (`MEDIA_MAX_BYTES`); uploads are refused past that.
- Setting `PINATA_JWT` switches new coins to public IPFS through Pinata instead. Coins already
  launched keep pointing at this server.

## Settings

Optional keys are set by running this in your own terminal and pasting the values when asked (input
is hidden, checked against Pinata and the RPC, then the site restarts):

```
ssh -t root@<server> askpump-keys
```

It sets `RPC_URL` and, if wanted, `PINATA_JWT` in `/etc/askpump-launch.env`. Use a paid RPC: the
public default rate-limits a busy site. The script's source is `deploy/askpump-keys` (installed at
`/usr/local/sbin/askpump-keys`).

## Logs and rollback

```
journalctl -u askpump-launch --since '10 minutes ago'
ln -sfn /opt/askpump-launch/releases/<previous> /opt/askpump-launch/current && systemctl restart askpump-launch
```
