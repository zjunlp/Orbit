"""Caller-owned immutable candidate snapshots; no Orbit state is written here."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat

MAX_SOURCE_FILES = 2000
MAX_SOURCE_BYTES = 64 * 1024 * 1024
MAX_SOURCE_ENTRIES = 20000
MAX_SOURCE_DEPTH = 64


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode("utf-8")


def write_json(path, value):
    with Path(path).open("xb") as stream:
        os.chmod(path, 0o600)
        stream.write(encode(value))


def _capture(source, *, expected_digest=None):
    source = Path(source)
    if source.is_symlink():
        raise ValueError("candidate source cannot be a symlink")
    source = source.resolve(strict=True)
    if not source.is_dir():
        raise ValueError("candidate source must be a directory")
    captured, byte_count, entry_count = [], 0, 0

    def walk(path, depth):
        nonlocal byte_count, entry_count
        relative = path.relative_to(source)
        if depth and (path.name in (".git", "__pycache__") or path.name.endswith(".pyc")):
            return
        if depth > MAX_SOURCE_DEPTH:
            raise ValueError("candidate source exceeds directory depth limit")
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise ValueError(f"candidate snapshots cannot contain symlinks: {relative}")
        if stat.S_ISDIR(info.st_mode):
            for child in sorted(path.iterdir()):
                entry_count += 1
                if entry_count > MAX_SOURCE_ENTRIES:
                    raise ValueError("candidate source exceeds directory entry limit")
                walk(child, depth + 1)
            return
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"candidate contains a non-regular file: {relative}")
        if len(captured) >= MAX_SOURCE_FILES:
            raise ValueError("candidate source exceeds file limit")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            before = os.fstat(fd)
            if not Path(f"/proc/self/fd/{fd}").resolve().is_relative_to(source):
                raise ValueError("candidate opened file leaves its source directory")
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                raise ValueError("candidate source must contain regular files without hard links")
            if byte_count + before.st_size > MAX_SOURCE_BYTES:
                raise ValueError("candidate source exceeds byte limit")
            parts, size = [], 0
            while size <= before.st_size:
                block = os.read(fd, before.st_size + 1 - size)
                if not block:
                    break
                parts.append(block)
                size += len(block)
            after = os.fstat(fd)
            fields = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns", "st_mode", "st_nlink")
            if size != before.st_size or any(getattr(before, key) != getattr(after, key) for key in fields):
                raise ValueError("candidate source changed during inspection")
            body = b"".join(parts)
            byte_count += size
            captured.append((relative.as_posix(), body, before.st_mode & 0o777))
        finally:
            os.close(fd)

    walk(source, 0)
    del walk  # Break the recursive closure retaining the file contents.
    if not captured:
        raise ValueError("candidate source is empty")
    captured.sort(key=lambda item: item[0].encode("utf-8"))
    entries = [[path, hashlib.sha256(body).hexdigest(), mode & 0o111]
               for path, body, mode in captured]
    digest = "sha256:" + hashlib.sha256(encode(["orbit.candidate-source/2", entries])).hexdigest()
    if expected_digest is not None and digest != expected_digest:
        legacy = "sha256:" + hashlib.sha256(encode([entry[:2] for entry in entries])).hexdigest()
        if expected_digest == legacy:
            raise ValueError("legacy candidate digest lacks executable bits. Review file permissions and re-evaluate the candidate.")
        raise ValueError("candidate source changed")
    return digest, captured


def source_digest(source):
    return _capture(source)[0]


def snapshot(source, destination):
    source, destination = Path(source), Path(destination).absolute()
    if destination.resolve().is_relative_to(source.resolve()):
        raise ValueError("candidate snapshot destination must be outside its source")
    before, captured = _capture(source)
    destination.mkdir(parents=True)
    try:
        for relative, body, mode in captured:
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as stream:
                stream.write(body)
            target.chmod(mode)
        del captured, body
        if source_digest(destination) != before or source_digest(source) != before:
            raise ValueError("candidate source changed while snapshotting")
    except BaseException:
        shutil.rmtree(destination)
        raise
    return destination, before
