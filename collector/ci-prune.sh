#!/usr/bin/python3
"""Bound disposable CI checkout storage; never mutate the Docker image store."""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import uuid

GIB = 1024 ** 3
BUILDS = Path('/srv/builds')
TMPFS = Path('/srv/tmpfs')
QUARANTINE = '.ci-checkout-cleanup'
# A full qualification exhausted the filesystem when it started with ~16 GiB
# free; even successful runs used >12 GiB. Collect between runs, not at the
# point a build has already exhausted the filesystem.
# 128 GiB rootfs. The warm test cache + Docker images settle around 51 GiB;
# a desktop release build can add >12 GiB. Start collecting at 40 GiB free and
# stop at 48 GiB so the next build has room. This guard only removes cold
# duplicate checkouts, not Docker images, so it needs more headroom than a
# Docker-pruning guard would.
TRIGGER = 40 * GIB
TARGET = 48 * GIB
MIN_CHECKOUT_AGE = 45 * 60
QUIET_SECONDS = 90
MAX_CHECKOUTS = 6
EVENTS = r'Checking for jobs.*received|Added job to processing list|Removed job from processing list'
JOB_CONTAINER = re.compile(r'^runner-.*-(?:build|predefined|helper|service(?:-\d+)?)$')


def free_bytes():
    fs = os.statvfs(BUILDS)
    return fs.f_bavail * fs.f_frsize


def output(argv, timeout=5):
    return subprocess.check_output(argv, text=True, stderr=subprocess.DEVNULL, timeout=timeout)


def idle():
    """Fail closed. Runner admission covers the phase before a job has a container."""
    try:
        pid = output(['systemctl', 'show', '-p', 'MainPID', '--value', 'gitlab-runner.service']).strip()
        if not pid.isdecimal() or int(pid) <= 0:
            return False
        running = output(['docker', 'ps', '--format', '{{.Names}}'])
        if any(JOB_CONTAINER.fullmatch(name) for name in running.splitlines()):
            return False
        raw = output(['journalctl', '-u', 'gitlab-runner.service', f'_PID={pid}',
                      '--grep=' + EVENTS, '-n', '1', '-o', 'json', '--no-pager']).strip()
        event = json.loads(raw)
        message = event.get('MESSAGE', '')
        if isinstance(message, list) and all(type(byte) is int for byte in message):
            message = bytes(message).decode('utf-8', errors='strict')
        if not isinstance(message, str):
            return False
        message = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', message)
        if 'Removed job from processing list' not in message or not re.search(r'\bbuilds=0\b', message):
            return False
        since = time.time() - int(event['__REALTIME_TIMESTAMP']) / 1_000_000
        return since >= QUIET_SECONDS
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
        return False


def directory(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode)
    except OSError:
        return False


def children(path):
    try:
        yield from (p for p in path.iterdir() if directory(p))
    except OSError:
        return


def checkout_stamp(path):
    try:
        git = path / '.git'
        if not directory(git) or not (git / 'HEAD').is_file() or not directory(git / 'objects'):
            return None
        return max(p.lstat().st_mtime_ns for p in (path, git, git / 'HEAD', git / 'objects', *((git / 'index',) if (git / 'index').is_file() else ())))
    except OSError:
        return None


def checkout_candidates(root, now_ns):
    newest = {}
    candidates = []

    def visit(path, key, depth):
        if depth > 7:
            return
        # A working tree can itself contain Git fixtures. Do not descend into any checkout.
        marker = path / '.git'
        if marker.exists() or marker.is_symlink():
            stamp = checkout_stamp(path)
            if stamp is not None and len(key) >= 2:
                newest[key] = max(newest.get(key, (0, path)), (stamp, path))
                if now_ns - stamp > MIN_CHECKOUT_AGE * 1_000_000_000:
                    candidates.append((stamp, path, key))
            return
        for child in children(path):
            if not child.name.startswith('.'):
                visit(child, (*key, child.name), depth + 1)

    for runner in children(root):
        if not re.fullmatch(r'[A-Za-z0-9_-]{6,24}', runner.name):
            continue
        for slot in children(runner):
            if slot.name.isdecimal():
                for group in children(slot):
                    if group.name == 'adea-ai':
                        visit(group, (group.name,), 1)
    return [(stamp, path) for stamp, path, key in sorted(candidates) if newest[key][1] != path]


def largest_first(entries):
    if not entries:
        return entries
    try:
        raw = output(['ionice', '-c3', 'nice', '-n', '19', 'du', '-sx', '-B1', '--',
                      *(str(p) for _, p in entries)], timeout=20)
        sizes = {}
        for line in raw.splitlines():
            count, sep, path = line.partition('\t')
            if sep and count.isdecimal():
                sizes[Path(path)] = int(count)
    except (OSError, subprocess.SubprocessError):
        return entries
    return sorted(entries, key=lambda entry: (-sizes.get(entry[1], 0), entry[0]))


def quarantine(root):
    path = root / QUARANTINE
    path.mkdir(mode=0o700, exist_ok=True)
    props = path.lstat()
    if not stat.S_ISDIR(props.st_mode) or props.st_uid != os.geteuid() or props.st_mode & 0o077:
        raise RuntimeError('unsafe cleanup quarantine')
    return path


def contains_mount(path):
    try:
        for row in Path('/proc/self/mountinfo').read_text().splitlines():
            raw = row.split()[4]
            mounted = Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), raw))
            if mounted.is_relative_to(path):
                return True
    except (OSError, IndexError, ValueError):
        return True
    return False


def retire(path, dest, unchanged, can_retire):
    if contains_mount(path) or not can_retire() or not unchanged():
        return False
    path.rename(dest)
    # GitLab can recreate its original path; do not delete that path after a rename.
    shutil.rmtree(dest)
    return True


def clean_old_job_temp(root, quiet, dry):
    if not directory(root):
        return
    floor = time.time() - quiet
    removed = 0
    for path in children(root):
        if not path.name.isdecimal():
            continue
        try:
            newest = path.lstat().st_mtime
            # An inaccessible entry is not evidence of old content.
            def fail(error):
                raise error
            for directory_path, dirs, files in os.walk(path, followlinks=False, onerror=fail):
                for name in dirs + files:
                    newest = max(newest, (Path(directory_path) / name).lstat().st_mtime)
                    if newest >= floor:
                        break
                if newest >= floor:
                    break
            if newest >= floor or contains_mount(path):
                continue
            if not idle():
                return
            if not dry:
                shutil.rmtree(path)
            removed += 1
        except OSError:
            continue
        if removed >= MAX_CHECKOUTS:
            break
    if removed:
        print(f'{"would remove" if dry else "removed"} {removed} aged job temp directories from {root}')


def recover_quarantine(root, dry):
    path = root / QUARANTINE
    if not directory(path):
        return
    dest_root = quarantine(root)
    for leftover in list(children(dest_root))[:MAX_CHECKOUTS]:
        if not re.fullmatch('[0-9a-f]{32}', leftover.name) or contains_mount(leftover):
            continue
        if not idle():
            return
        if not dry:
            shutil.rmtree(leftover)


def main(dry):
    initial = free_bytes()
    print(f'available={initial} target={TARGET} trigger={TRIGGER} dry={int(dry)}')
    if not idle():
        print('active or recently active GitLab job, or uncertain runner state: cleanup deferred')
        return
    # Interrupted retirement may leave disk behind even if no duplicate remains.
    # Only recover this script's own root-owned quarantine, and only when idle.
    recover_quarantine(BUILDS, dry)
    clean_old_job_temp(BUILDS / '.tmp', 24 * 3600, dry)
    clean_old_job_temp(TMPFS, 2 * 3600, dry)
    if free_bytes() >= TRIGGER:
        print('above free-space trigger; checkout cleanup not needed')
        return
    if not idle():
        return
    entries = largest_first(checkout_candidates(BUILDS, time.time_ns()))
    print(f'{len(entries)} cold duplicate checkout candidates; keeping newest checkout per repository')
    if dry:
        for _, path in entries[:MAX_CHECKOUTS]:
            print(f'would evict checkout {Path(*path.relative_to(BUILDS).parts[2:])}')
        return
    if entries and idle():
        dest_root = quarantine(BUILDS)
        for stamp, path in entries[:MAX_CHECKOUTS]:
            if free_bytes() >= TARGET:
                break
            try:
                if not retire(path, dest_root / uuid.uuid4().hex,
                              lambda: checkout_stamp(path) == stamp, idle):
                    print('checkout changed or job admitted; ending cleanup')
                    break
                print(f'evicted cold checkout {Path(*path.relative_to(BUILDS).parts[2:])} available={free_bytes()}')
            except OSError as error:
                print(f'checkout cleanup stopped safely: {error}', file=sys.stderr)
                break
    final = free_bytes()
    print(f'checkout cleanup finished available={final} change={final - initial} '
          f'target_shortfall={max(0, TARGET - final)}')


if __name__ == '__main__':
    main(os.environ.get('DRY_RUN') == '1' or '--dry-run' in sys.argv)
