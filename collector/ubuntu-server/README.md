# ubuntu-server (VM 104) host limits

These files are deployed on the GitLab runner VM alongside the Docker/runner
units in `collector/`.

- `10-ci-noise-filter.conf` -> `/etc/rsyslog.d/10-ci-noise-filter.conf`
  Drops Docker veth/scope/containerd/dockerd-info log churn from file syslog.
- `logrotate-rsyslog` -> `/etc/logrotate.d/rsyslog`
  Adds `su root syslog` (required for `/var/log` 775 root:syslog) and
  `maxsize 50M` with 4 compressed rotations.
- `journald-99-ci.conf` -> `/etc/systemd/journald.conf.d/99-ci.conf`
  Caps the persistent journal at 1 GiB and stores warnings/errors only.
- `systemd-networkd-10-filter-docker-sysctl.conf` ->
  `/etc/systemd/system/systemd-networkd.service.d/10-filter-docker-sysctl.conf`
- `networkd-dispatcher-10-filter.log.conf` ->
  `/etc/systemd/system/networkd-dispatcher.service.d/10-filter.log.conf`
- `tailscaled-10-filter.log.conf` ->
  `/etc/systemd/system/tailscaled.service.d/10-filter.log.conf`
- `docker-10-filter.log.conf` ->
  `/etc/systemd/system/docker.service.d/10-filter.log.conf`
  Journald `LogFilterPatterns` that drop per-job link/sysctl chatter.

`networkd-dispatcher.service` itself is disabled on this VM (it has no scripts
beyond chrony's offline toggle and spawned `networkctl` for every veth).

Cache pruning is installed separately from `ci-cache-prune.py`:

```sh
install -m 0755 collector/ci-cache-prune.py /usr/local/sbin/ci-cache-prune
install -m 0644 collector/ci-cache-prune.{service,timer} /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now ci-cache-prune.timer
```
