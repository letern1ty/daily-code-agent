"""Personal storage coverage. Read filesystem metadata only and publish one total per root."""

import json
import os
import stat
from datetime import datetime, timedelta, timezone
from pathlib import Path


# These are owned by the corresponding application, privacy system or remote provider.
ROOT_METADATA_ONLY = {".Trash", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker"}
LIBRARY_METADATA_ONLY = {
    "Calendars",
    "CloudStorage",
    "Cookies",
    "HomeKit",
    "IdentityServices",
    "Keychains",
    "Mail",
    "Messages",
    "Mobile Documents",
    "Safari",
    "Suggestions",
}
DATALESS = 0x40000000  # Darwin SF_DATALESS
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
INTERVAL = timedelta(days=6, hours=12)


def directory_total(path):
    result = {"allocatedBytes": 0, "files": 0, "errors": 0, "boundaries": 0}
    seen_links = set()

    def add(st):
        if not stat.S_ISDIR(st.st_mode) and st.st_nlink > 1:
            key = (st.st_dev, st.st_ino)
            if key in seen_links:
                return
            seen_links.add(key)
        result["allocatedBytes"] += st.st_blocks * 512
        if stat.S_ISREG(st.st_mode):
            result["files"] += 1

    def walk(fd, level, root_device):
        with os.scandir(fd) as entries:
            for entry in entries:
                try:
                    st = entry.stat(follow_symlinks=False)
                    if st.st_dev != root_device:
                        result["boundaries"] += 1
                        continue
                    add(st)
                    if not stat.S_ISDIR(st.st_mode):
                        continue
                    if getattr(st, "st_flags", 0) & DATALESS or (
                        level == 0 and path == Path.home() / "Library" and entry.name in LIBRARY_METADATA_ONLY
                    ):
                        result["boundaries"] += 1
                        continue
                    child = os.open(entry.name, DIRECTORY_FLAGS, dir_fd=fd)
                    try:
                        if os.path.samestat(st, os.fstat(child)):
                            walk(child, level + 1, root_device)
                        else:
                            result["errors"] += 1
                    finally:
                        os.close(child)
                except (OSError, RecursionError):
                    result["errors"] += 1

    before = path.lstat()
    if before.st_dev != Path.home().stat().st_dev or getattr(before, "st_flags", 0) & DATALESS:
        raise OSError("外部卷或云端占位目录")
    root = os.open(path, DIRECTORY_FLAGS)
    try:
        st = os.fstat(root)
        if not os.path.samestat(before, st) or getattr(st, "st_flags", 0) & DATALESS:
            raise OSError("目录身份或本地状态已改变")
        add(st)
        walk(root, 0, st.st_dev)
    finally:
        os.close(root)
    return result


def refresh_capacity(db):
    """Measure local user roots weekly; keep the last comparable measurement for growth."""
    when = datetime.now(timezone.utc)
    home = Path.home()
    now = when.isoformat(timespec="seconds")
    namespace = "directory:"
    existing = {
        key: json.loads(value)
        for key, value in db.execute("SELECT id,entry FROM coverage WHERE id LIKE 'directory:%'")
    }
    current = set()

    def save(info):
        db.execute(
            "INSERT OR REPLACE INTO coverage VALUES (?,?)", (info["id"], json.dumps(info, ensure_ascii=False))
        )

    with os.scandir(home) as children:
        directories = sorted(e.name for e in children if e.is_dir(follow_symlinks=False))
    for label in directories:
        path = home / label
        key = namespace + str(path)
        current.add(key)
        prev = existing.get(key)
        if prev and prev["status"] != "offline" and when - datetime.fromisoformat(prev["scannedAt"]) < INTERVAL:
            continue
        record = {
            "id": key,
            "label": "~/" + label,
            "path": str(path),
            "kind": "个人目录容量",
            "scope": "personal",
            "scannedAt": now,
            "status": "measured",
            "allocatedBytes": None,
            "files": None,
            "errors": 0,
        }
        if label in ROOT_METADATA_ONLY:
            record.update(status="excluded", detail="由凭据、容器或系统工具管理，本轮只登记入口。")
        else:
            try:
                record.update(directory_total(path))
                incomplete = bool(record["errors"] or record["boundaries"])
                record["status"] = "partial" if incomplete else "measured"
                note = (
                    ("按本地分配块计量。跳过或无法读取 %d 处。" % (record["boundaries"] + record["errors"]))
                    if incomplete
                    else "按本地分配块计量，硬链接在本目录内只计一次。"
                )
                if prev and prev.get("status") == "measured" and not incomplete:
                    change = record["allocatedBytes"] - prev["allocatedBytes"]
                    record.update(
                        previousAllocatedBytes=prev["allocatedBytes"],
                        previousScannedAt=prev["scannedAt"],
                        deltaBytes=change,
                    )
                    note += " 较上次同口径变化 %+.2f GiB。" % (change / 2**30)
                record["detail"] = note
            except OSError:
                record.update(status="partial", errors=1, detail="目录不可读取；占用未知。")
        save(record)
    for key in existing.keys() - current:
        record = existing[key]
        if record["status"] != "offline":
            record.update(status="offline", detail="本次未发现原入口，保留上次记录及采样日期。")
            save(record)
