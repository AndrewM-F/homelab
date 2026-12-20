#!/usr/bin/env python3
"""Bound CI build/test caches and stale replay baselines.

Per-cache rules combine an age retention window with a size cap. Entries or
files touched in the last 48h are never evicted by the size cap (relatime may
be up to 24h stale), so eviction cannot race a job's first cache read. Age
eviction removes only long-idle data. Safe to run while jobs are running.
"""
import os
import re
import shutil
import stat
import subprocess
import sys
import time

GiB = 1024 ** 3
MiB = 1024 ** 2
DAY = 86400
NOW = time.time()
PROTECT = 48 * 3600
VER_RE = re.compile(r"@@@\d+$")


def fmt(n):
    return f"{n / GiB:.2f}GiB"


def tree_stats(path, seen=None):
    """Disk bytes under path and the newest atime.

    Hardlinks are common in uv/cargo caches; count each inode once across the
    whole prune invocation so the cap tracks actual disk usage like du(1).
    """
    size = 0
    newest = 0.0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for name in files:
            p = os.path.join(root, name)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            key = (st.st_dev, st.st_ino)
            if seen is None or key not in seen:
                if seen is not None:
                    seen.add(key)
                size += st.st_blocks * 512
            if st.st_atime > newest:
                newest = st.st_atime
    if newest == 0.0:
        try:
            newest = max(os.stat(path).st_mtime, os.stat(path).st_atime)
        except OSError:
            newest = NOW
    return size, newest


def remove_path(path):
    try:
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path)
        else:
            os.unlink(path)
        return True
    except FileNotFoundError:
        return True
    except OSError as exc:
        print(f"warn: cannot remove {path}: {exc}", file=sys.stderr)
        return False


def prune_entries(name, root, retention_days, max_bytes, mode="dirs"):
    if not os.path.isdir(root):
        return
    entries = []
    if mode == "bun":
        for child in os.listdir(root):
            p = os.path.join(root, child)
            if VER_RE.search(child):
                if os.path.isdir(p) and not os.path.islink(p):
                    entries.append(p)
            elif child.startswith("@") and os.path.isdir(p) and not os.path.islink(p):
                for sub in os.listdir(p):
                    sp = os.path.join(p, sub)
                    if VER_RE.search(sub) and os.path.isdir(sp) and not os.path.islink(sp):
                        entries.append(sp)
    else:
        for child in os.listdir(root):
            p = os.path.join(root, child)
            if os.path.isdir(p) and not os.path.islink(p):
                entries.append(p)
    stats = []
    total = 0
    seen = set()
    for p in entries:
        size, newest = tree_stats(p, seen)
        stats.append([p, size, newest])
        total += size
    before = total
    cutoff = NOW - retention_days * DAY
    keep = []
    for rec in stats:
        p, size, newest = rec
        if newest < cutoff:
            if remove_path(p):
                total -= size
        else:
            keep.append(rec)
    if total > max_bytes:
        keep.sort(key=lambda r: r[2])
        for rec in keep:
            p, size, newest = rec
            if total > max_bytes and newest < NOW - PROTECT:
                if remove_path(p):
                    total -= size
            else:
                continue
    over = total > max_bytes
    print(f"{name}: {fmt(before)} -> {fmt(total)} (cap {fmt(max_bytes)}, keep {retention_days}d)"
          + (" [over cap: hot data]" if over else ""))
    if mode == "bun":
        for root_dir, dirs, names in os.walk(root, followlinks=False):
            for n in list(dirs) + list(names):
                p = os.path.join(root_dir, n)
                if os.path.islink(p) and not os.path.exists(p):
                    try:
                        os.unlink(p)
                    except OSError:
                        pass


def prune_files(name, root, retention_days, max_bytes):
    if not os.path.isdir(root):
        return
    files = []
    total = 0
    seen = set()
    for root_dir, _dirs, names in os.walk(root, followlinks=False):
        for n in names:
            p = os.path.join(root_dir, n)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            key = (st.st_dev, st.st_ino)
            if key in seen:
                size = 0
            else:
                seen.add(key)
                size = st.st_blocks * 512
            files.append([p, size, st.st_atime])
            total += size
    before = total
    cutoff = NOW - retention_days * DAY
    keep = []
    for rec in files:
        p, size, atime = rec
        if atime < cutoff:
            if remove_path(p):
                total -= size
        else:
            keep.append(rec)
    if total > max_bytes:
        keep.sort(key=lambda r: r[2])
        for rec in keep:
            p, size, atime = rec
            if total > max_bytes and atime < NOW - PROTECT:
                if remove_path(p):
                    total -= size
    for root_dir, _dirs, _names in os.walk(root, topdown=False):
        if os.path.abspath(root_dir) == os.path.abspath(root):
            continue
        try:
            os.rmdir(root_dir)
        except OSError:
            pass
    over = total > max_bytes
    print(f"{name}: {fmt(before)} -> {fmt(total)} (cap {fmt(max_bytes)}, keep {retention_days}d)"
          + (" [over cap: hot data]" if over else ""))


def prune_replay(path, days=7):
    if not os.path.isdir(path):
        return
    cutoff = NOW - days * DAY
    for child in os.listdir(path):
        if not child.startswith("cp-baseline."):
            continue
        p = os.path.join(path, child)
        if not os.path.isdir(p) or os.path.islink(p):
            continue
        size = 0
        newest = 0.0
        for root_dir, _dirs, names in os.walk(p, followlinks=False):
            for n in names:
                fp = os.path.join(root_dir, n)
                try:
                    st = os.lstat(fp)
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode):
                    size += st.st_blocks * 512
                    newest = max(newest, st.st_atime, st.st_mtime)
        if newest and newest < cutoff:
            if remove_path(p):
                print(f"replay: removed {child} ({fmt(size)}, idle {int((NOW-newest)/DAY)}d)")


def prune_docker_images(max_age_days=45, max_bytes=25 * GiB):
    """Evict unused CI images that are older than max_age_days or over cap.

    Any image referenced by a container (running, created or exited) is kept.
    Pinned repo images used by jobs stay cached until they have been idle for
    45 days; this bounds image-store growth from template/digest changes while
    preserving fast re-use of current test images.
    """
    if not shutil.which("docker"):
        return
    try:
        ids = subprocess.check_output(
            ["docker", "image", "ls", "--no-trunc", "--format", "{{.ID}}"],
            text=True, stderr=subprocess.DEVNULL,
        ).split()
    except Exception:
        return
    ids = sorted(set(ids))
    if not ids:
        return
    images = []
    for image_id in ids:
        try:
            meta = subprocess.check_output(
                ["docker", "image", "inspect", "-f", "{{.Created}}|{{.Size}}", image_id],
                text=True, stderr=subprocess.DEVNULL,
            ).strip().split("|", 1)
            # Created looks like 2026-12-01T21:19:03.473443931Z
            created = time.strptime(meta[0][:19], "%Y-%m-%dT%H:%M:%S")
            created_epoch = time.mktime(created) - time.timezone
            size = int(meta[1])
        except Exception:
            continue
        images.append([image_id, created_epoch, size])
    if not images:
        return

    def in_use(image_id):
        try:
            out = subprocess.check_output(
                ["docker", "ps", "-aq", "--filter", f"ancestor={image_id}"],
                text=True, stderr=subprocess.DEVNULL,
            ).strip()
            return bool(out)
        except Exception:
            return True  # fail closed: never delete if query fails

    before = sum(i[2] for i in images)
    total = before
    removed = []
    oldest_kept = []
    for image_id, created, size in images:
        if created < NOW - max_age_days * DAY and not in_use(image_id):
            try:
                subprocess.run(["docker", "image", "rm", "-f", image_id],
                               check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                total -= size
                removed.append((image_id, size))
                continue
            except Exception:
                pass
        oldest_kept.append([image_id, created, size])
    if total > max_bytes:
        for image_id, created, size in sorted(oldest_kept, key=lambda i: i[1]):
            if total <= max_bytes:
                break
            if created > NOW - DAY or in_use(image_id):
                continue
            try:
                subprocess.run(["docker", "image", "rm", "-f", image_id],
                               check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                total -= size
                removed.append((image_id, size))
            except Exception:
                pass
    over = total > max_bytes
    print(f"docker-images: {fmt(before)} -> {fmt(total)} (keep {max_age_days}d, cap {fmt(max_bytes)}, removed {len(removed)})"
          + (" [over cap: active images]" if over else ""))


def main():
    # Package/archive caches: evict whole package-version entries, never
    # individual files inside an extracted package.
    prune_entries("bun-cache", "/srv/mise/cache/bun", 14, 12 * GiB, "bun")
    prune_entries("fixer-bun-cache", "/home/adea-fixer/.bun/install/cache", 14, 5 * GiB, "bun")
    prune_entries("uv-archive", "/srv/mise/cache/uv/archive-v0", 30, 4 * GiB, "dirs")
    prune_entries("gradle-wrapper", "/srv/mise/gradle/wrapper/dists", 30, 2 * GiB, "dirs")

    # Service/download/registry caches: file-level age + cap.
    prune_files("cargo-target", "/srv/mise/cache/adea-cargo-target-v2-20261114", 30, 14 * GiB)
    prune_files("test-suite-cargo", "/srv/mise/cache/test-suite-cargo", 14, 4 * GiB)
    prune_files("gradle-caches", "/srv/mise/gradle/caches", 30, 2 * GiB)
    prune_files("downloads-cas", "/srv/mise/cache/downloads-cas", 14, 1 * GiB)
    prune_files("invocation-downloads", "/srv/mise/cache/invocation-downloads", 30, 512 * MiB)
    prune_files("cargo-registry", "/srv/mise/cache/cargo", 30, 1 * GiB)
    prune_files("npm-cache", "/srv/mise/cache/npm", 30, 1 * GiB)
    prune_files("mise-downloads", "/srv/mise/downloads", 30, 2 * GiB)
    prune_files("root-mise-downloads-cas", "/root/.cache/mise/downloads-cas", 30, 1024 * MiB)
    prune_files("fixer-mise-downloads-cas", "/home/adea-fixer/.cache/mise/downloads-cas", 30, 512 * MiB)
    prune_replay("/var/lib/adea-replay", 7)
    prune_docker_images(45, 25 * GiB)


if __name__ == "__main__":
    main()
