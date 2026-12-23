#!/usr/bin/env python3
"""本地文件的登记、引用、可恢复清理。discover 只读取元数据。"""

import argparse
import csv
import fcntl
import hashlib
import json
import os
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

HOME = Path.home()
CODEX = HOME / "Documents/Codex"
STORE = HOME / "Library/Application Support/DailyCodeAgent/file-governance"
ROLES = ("temporary", "work", "delivery", "evidence", "original", "unclassified")
PROTECTED = {"delivery", "evidence", "original"}
RULES = {
    "generation": "过程件进入任务工作区，交付件进入交付区。外部原件原位登记，收纳时记录来源与任务。",
    "closeout": "收口时固定交付、原件和证据。仅明确标为临时、已核对引用且有恢复依据的文件可隔离。",
    "periodic": "每周刷新索引、容量和同内容待复核列表。隔离可按 ID 恢复，满 30 天后须重新核查并获授权才可清除。",
    "protection": "安全、质量证据、交付件、知识引用、用途不明及正在使用的文件持续保留。权限与在线状态未知时只登记。",
}
SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (task TEXT PRIMARY KEY, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assets (
 id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, task TEXT NOT NULL, project TEXT NOT NULL,
 scope TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, size INTEGER NOT NULL,
 signature TEXT NOT NULL, digest TEXT, reason TEXT NOT NULL, canonical TEXT, rebuild TEXT,
 knowledge TEXT NOT NULL DEFAULT '[]', refs TEXT NOT NULL DEFAULT '[]', updated TEXT NOT NULL,
 quarantined_at TEXT, previous TEXT NOT NULL DEFAULT '[]', destination TEXT);
CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, asset TEXT, action TEXT, at TEXT, size INTEGER, reason TEXT);
CREATE TABLE IF NOT EXISTS duplicates(asset TEXT,peer TEXT,group_id TEXT,reason TEXT,PRIMARY KEY(asset,peer));
CREATE TABLE IF NOT EXISTS review_state(name TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS known_sources(path TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS batches (batch TEXT NOT NULL, asset TEXT NOT NULL, PRIMARY KEY(batch,asset));
CREATE TABLE IF NOT EXISTS coverage (id TEXT PRIMARY KEY, entry TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS assets_task ON assets (task);
CREATE INDEX IF NOT EXISTS assets_signature ON assets (signature);
"""
SKIP = {".git", "node_modules", ".venv", "venv", "site-packages", "repos", "worktrees", "vendor", "deps"}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def check(ok, why):
    if not ok:
        raise ValueError(why)


def local_path(value, regular=False):
    path = Path(value).expanduser().absolute()
    check(path.resolve(strict=False) == path, f"路径含符号链接或上级跳转：{path}")
    if regular:
        info = path.lstat()
        check(
            stat.S_ISREG(info.st_mode) and not (getattr(info, "st_flags", 0) & 0x40000000),
            f"需要已下载的普通文件：{path}",
        )
    return path


def identity(info):
    return json.dumps(
        [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, getattr(info, "st_birthtime", 0)]
    )


def fingerprint(path):
    with os.fdopen(os.open(local_path(path, True), os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
        before = identity(os.fstat(f.fileno()))
        h = hashlib.sha256()
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
        check(before == identity(os.fstat(f.fileno())) == identity(path.lstat()), "读取期间文件发生变化")
        return before, h.hexdigest()


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    check(
        path.resolve() == path
        and stat.S_ISDIR(info.st_mode)
        and info.st_uid == os.getuid()
        and not info.st_mode & 0o077,
        "治理存储必须是本人的 0700 实体目录",
    )


@contextmanager
def database():
    os.umask(0o077)
    private_dir(STORE)
    private_dir(STORE / "quarantine")
    with os.fdopen(os.open(STORE / "lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), "rb+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        db = sqlite3.connect(STORE / "index.sqlite")
        db.row_factory = sqlite3.Row
        try:
            db.executescript(SCHEMA)
            yield db
            db.commit()
            publish(db)
        finally:
            db.close()


def task_status(db, task):
    row = db.execute("SELECT status FROM tasks WHERE task=?", (task,)).fetchone()
    return row[0] if row else "open"


def ensure_task(db, task):
    db.execute("INSERT OR IGNORE INTO tasks VALUES (?,'open')", (task,))


def by_key(db, key):
    row = db.execute(
        "SELECT * FROM assets WHERE id=? OR path=?", (key, str(Path(key).expanduser().absolute()))
    ).fetchone()
    check(row is not None, f"未登记 {key}")
    return row


def same_role_update(row, role, scope):
    check(row["knowledge"] == "[]" or row["scope"] == scope, "已有知识引用的资产不能跨范围修改")
    check(row["scope"] == scope or row["status"] == "discovered", "已登记文件的范围需独立迁移")
    check(row["role"] not in PROTECTED or role in PROTECTED, "受保护文件不能改为临时文件")
    check(
        row["status"] not in ("quarantined", "purged") and not row["status"].startswith("pending-"),
        "隔离中或操作未完成，请先恢复",
    )


def register_one(db, path, task, project, scope, role, reason, canonical=None, rebuild=None, explicit=True):
    path = local_path(path, True)
    check(STORE != path and STORE not in path.parents, "治理索引本身不能登记")
    st = path.lstat()
    row = db.execute("SELECT * FROM assets WHERE path=?", (str(path),)).fetchone()
    if row and row["signature"] != identity(st):
        db.execute("DELETE FROM duplicates WHERE asset=? OR peer=?", (row["id"], row["id"]))
    if not row and not explicit and st.st_nlink == 1:
        # 只有同一出生时间、设备和 inode 的唯一失联文件才沿用身份，路径相似不够。
        born = getattr(st, "st_birthtime", 0)
        signature = identity(st)
        old = db.execute(
            "SELECT * FROM assets WHERE signature=? AND status NOT IN ('quarantined','purged') AND status NOT LIKE 'pending-%'",
            (signature,),
        ).fetchall()
        matches = [r for r in old if born and not os.path.lexists(r["path"])]
        if len(matches) == 1:
            old = matches[0]
            # 保留同一任务的权限。跨目录归属变动时降到本机个人可见。
            new_scope = old["scope"] if old["task"] == task else "personal"
            db.execute(
                "UPDATE assets SET path=?,scope=?,updated=? WHERE id=?", (str(path), new_scope, now(), old["id"])
            )
            return old["id"]
    if row and not explicit:
        # 发现不会给已经登记的临时文件重签，也不会改变保护等级。
        if row["status"] == "discovered" and row["signature"] != identity(st):
            db.execute(
                "UPDATE assets SET size=?,signature=?,updated=? WHERE id=?",
                (st.st_size, identity(st), now(), row["id"]),
            )
        elif row["digest"] and row["status"] in ("identified", "restored") and row["signature"] != identity(st):
            db.execute("UPDATE assets SET status='changed',updated=? WHERE id=?", (now(), row["id"]))
        return row["id"]
    if row:
        same_role_update(row, role, scope)
    digest = None
    sig = identity(st)
    if explicit:
        sig, digest = fingerprint(path)
    if role == "temporary":
        check(
            task and reason and (bool(canonical) != bool(rebuild)),
            "临时文件必须填写用途复核依据，并在 --duplicate-of 和 --rebuild-from 中选一项",
        )
        check(managed_work(path), "只有受管任务的 work/ 可执行临时文件清理")
        if canonical:
            target = by_key(db, canonical)
            check(
                target["id"] != (row["id"] if row else None)
                and target["role"] in PROTECTED
                and target["scope"] == scope
                and target["status"] not in ("missing", "purged", "quarantined"),
                "正式副本须同范围且受保护",
            )
            check(fingerprint(Path(target["path"]))[1] == digest, "正式副本内容不同")
            canonical = target["id"]
        if rebuild:
            check(local_path(rebuild, True) != path, "重建依据不能是文件本身")
            rebuild = json.dumps(
                [str(local_path(rebuild, True)), fingerprint(local_path(rebuild, True))[1]], ensure_ascii=False
            )
    else:
        check(not canonical and not rebuild, "只有临时文件有清理依据")
    ensure_task(db, task)
    if explicit and role in ("temporary", "work") and (not row or row["task"] != task or row["digest"] != digest):
        db.execute("UPDATE tasks SET status='open' WHERE task=?", (task,))
    asset_id = row["id"] if row else str(uuid.uuid4())
    status = "identified" if explicit else "discovered"
    previous = json.loads(row["previous"]) if row else []
    if row and row["digest"] and row["digest"] != digest:
        previous.append({"sha256": row["digest"], "sizeBytes": row["size"], "registeredAt": row["updated"]})
    db.execute(
        """INSERT INTO assets(id,path,task,project,scope,role,status,size,signature,digest,reason,canonical,rebuild,updated,previous)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET task=excluded.task,project=excluded.project,
    scope=excluded.scope,role=excluded.role,status=excluded.status,size=excluded.size,signature=excluded.signature,
    digest=excluded.digest,reason=excluded.reason,canonical=excluded.canonical,rebuild=excluded.rebuild,updated=excluded.updated,previous=excluded.previous""",
        (
            asset_id,
            str(path),
            task,
            project,
            scope,
            role,
            status,
            st.st_size,
            sig,
            digest,
            reason,
            canonical,
            rebuild,
            now(),
            json.dumps(previous),
        ),
    )
    return asset_id


def managed_work(path):
    if CODEX not in path.parents:
        return False
    parts = path.relative_to(CODEX).parts
    dated = len(parts) >= 4 and re.fullmatch(r"\d{4}-\d\d-\d\d", parts[0]) and parts[2] == "work"
    archived = parts[:2] == ("frontend-workflow-archive", "projects") and "work" in parts[5:-1]
    if not (dated or archived):
        return False
    return not any(
        (d / ".git").exists() or (d / ".git").is_symlink()
        for d in path.parents
        if d == CODEX or CODEX in d.parents
    )


def traversed(root, maxdepth=None):
    if root.is_symlink() or not root.is_dir():
        return
    for directory, dirs, files in os.walk(root, followlinks=False, onerror=lambda exc: None):
        base = Path(directory)
        if ".git" in dirs or ".git" in files:
            dirs.clear()
            continue
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP and not (base / d).is_symlink()]
        if maxdepth is not None and len(base.relative_to(root).parts) >= maxdepth:
            dirs.clear()
        for name in files:
            path = base / name
            if (
                name.startswith(".")
                or name in ("id_rsa", "id_ed25519", "credentials.json")
                or name.lower().endswith((".icloud", ".pem", ".p12", ".pfx", ".key", ".keychain-db"))
                or path.is_symlink()
            ):
                continue
            try:
                st = path.lstat()
                if stat.S_ISREG(st.st_mode) and not (getattr(st, "st_flags", 0) & 0x40000000):
                    yield path
            except OSError:
                continue


def discover(db, baseline=None):
    if baseline:
        with open(baseline, encoding="utf-8-sig") as source:
            for r in csv.DictReader(source):
                entry = {
                    "id": "baseline:"
                    + r["卷或容器"]
                    + ":"
                    + r["行类型"]
                    + ":"
                    + r["目录或对象"]
                    + ":"
                    + r["绝对路径（数据卷用实体入口）"],
                    "label": r["目录或对象"],
                    "kind": r["行类型"],
                    "path": r["绝对路径（数据卷用实体入口）"],
                    "scope": "personal",
                    "status": "partial" if int(r["访问错误数"] or 0) else "measured",
                    "allocatedBytes": int(r["本地已分配字节"]) if r["本地已分配字节"] else None,
                    "files": int(r["可见普通文件数"]) if r["可见普通文件数"] else None,
                    "errors": int(r["访问错误数"] or 0),
                    "scannedAt": r["基线日期"],
                    "detail": r["覆盖状态"],
                }
                db.execute(
                    "INSERT OR REPLACE INTO coverage VALUES (?,?)",
                    (entry["id"], json.dumps(entry, ensure_ascii=False)),
                )
    roots = [
        (HOME / "Desktop", "桌面", "unclassified", 0),
        (HOME / "Downloads", "下载", "unclassified", 0),
        (HOME / "Documents", "文稿", "unclassified", 0),
    ]
    for t in sorted(CODEX.glob("????-??-??/*")):
        if t.is_symlink() or not t.is_dir():
            continue
        for name, role, depth in [("work", "work", 0), ("outputs", "delivery", 4)]:
            if (t / name).is_dir():
                roots.append((t / name, str(t.relative_to(CODEX)), role, depth))
    archive = CODEX / "frontend-workflow-archive"
    for folder in ["intake", "incoming", "projects"]:
        if (archive / folder).is_dir():
            roots.append((archive / folder, "前端工作流归档", "original" if folder != "projects" else "work", 5))
    total = 0
    discovered = {}
    for root, task, role, depth in roots:
        area = (
            str(root)
            if task in ("桌面", "下载", "文稿")
            else (
                "正式前端任务归档"
                if archive in root.parents
                else ("任务工作目录" if role == "work" else "任务交付目录")
            )
        )
        entry = discovered.setdefault(
            area,
            {
                "id": "files:" + area,
                "label": area,
                "kind": "文件索引范围",
                "path": str(root) if area.startswith("/") else str(archive if archive in root.parents else CODEX),
                "scope": "personal",
                "status": "discovered",
                "allocatedBytes": None,
                "files": 0,
                "errors": None,
                "scannedAt": now(),
                "detail": f"读取可访问普通文件元数据，目录深度上限 {depth}；忽略符号链接、仓库及依赖、云端占位、凭据。",
            },
        )
        if not root.is_dir():
            entry["status"] = "offline"
        for path in traversed(root, depth):
            try:
                register_one(
                    db, path, task, task, "personal", role, "已有目录的用途；内容待按任务核对", explicit=False
                )
                total += 1
                entry["files"] += 1
            except (OSError, ValueError):
                continue
    for entry in discovered.values():
        db.execute(
            "INSERT OR REPLACE INTO coverage VALUES (?,?)", (entry["id"], json.dumps(entry, ensure_ascii=False))
        )
    online = set()
    for mount in [Path("/"), Path("/System/Volumes/Data"), *Path("/Volumes").glob("*")]:
        if mount.is_symlink():
            continue
        try:
            info = os.statvfs(mount)
            online.add("volume:" + str(mount))
            entry = {
                "id": "volume:" + str(mount),
                "label": str(mount),
                "kind": "当前卷状态",
                "path": str(mount),
                "scope": "personal",
                "status": "measured",
                "capacityBytes": info.f_blocks * info.f_frsize,
                "freeBytes": info.f_bavail * info.f_frsize,
                "allocatedBytes": (info.f_blocks - info.f_bfree) * info.f_frsize,
                "files": None,
                "errors": None,
                "scannedAt": now(),
                "detail": "卷统计；同一 APFS 容器共享空间，不能跨行求和",
            }
            db.execute(
                "INSERT OR REPLACE INTO coverage VALUES (?,?)",
                (entry["id"], json.dumps(entry, ensure_ascii=False)),
            )
        except OSError:
            continue
    for row in db.execute("SELECT id,entry FROM coverage WHERE id LIKE 'volume:%'").fetchall():
        if row["id"] not in online:
            entry = json.loads(row["entry"])
            entry["status"] = "offline"
            entry["detail"] = "当前扫描未见该挂载卷；容量沿用最后一次采样。"
            db.execute(
                "UPDATE coverage SET entry=? WHERE id=?", (json.dumps(entry, ensure_ascii=False), row["id"])
            )
    for row in db.execute(
        "SELECT id,path,status FROM assets WHERE status NOT IN ('quarantined','purged') AND status NOT LIKE 'pending-%'"
    ).fetchall():
        if not Path(row["path"]).is_file() and row["status"] != "missing":
            db.execute("UPDATE assets SET status='missing' WHERE id=?", (row["id"],))
        elif Path(row["path"]).is_file() and row["status"] == "missing":
            db.execute(
                "UPDATE assets SET status=CASE WHEN digest IS NULL THEN 'discovered' ELSE 'identified' END WHERE id=?",
                (row["id"],),
            )
    # 复核的文件可能位于常规发现深度以外。只查元数据即可使过时的哈希关系失效。
    for asset in db.execute(
        "SELECT id,path,signature FROM assets WHERE id IN (SELECT asset FROM duplicates UNION SELECT peer FROM duplicates)"
    ).fetchall():
        try:
            current = identity(local_path(asset["path"], True).lstat())
        except (OSError, ValueError):
            current = None
        if current != asset["signature"]:
            db.execute("DELETE FROM duplicates WHERE asset=? OR peer=?", (asset["id"], asset["id"]))
    from file_governance_review import knowledge_sources

    knowledge_sources(db, HOME)
    from file_governance_capacity import refresh_capacity

    refresh_capacity(db)
    return {"discoveredFiles": total, "roots": len(roots)}


def retained(db, row):
    incoming = db.execute(
        "SELECT id,refs,canonical FROM assets WHERE (refs!='[]' OR canonical=?) AND status!='purged'",
        (row["id"],),
    )
    return bool(
        json.loads(row["knowledge"])
        or any(x["canonical"] == row["id"] or row["id"] in json.loads(x["refs"]) for x in incoming)
    )


def check_eligible(db, row, path, opened, links=1):
    check(
        row["role"] == "temporary" and task_status(db, row["task"]) == "closed",
        "任务未关闭或不是明确登记的临时文件",
    )
    check(not retained(db, row), "有知识、证据或其他文件引用")
    check(managed_work(Path(row["path"])), "原路径不在受管的任务工作区")
    from file_governance_review import has_knowledge_reference

    check(not has_knowledge_reference(db, HOME, Path(row["path"])), "当前知识来源仍引用原路径")
    local_path(path, True)
    check(str(path) not in opened and str(Path(row["path"])) not in opened, "文件在使用中")
    sig, digest = fingerprint(path)
    check(
        sig == row["signature"] and digest == row["digest"] and path.stat().st_nlink == links,
        "文件版本、身份或硬链接已变化",
    )
    if row["canonical"]:
        target = by_key(db, row["canonical"])
        check(
            target["role"] in PROTECTED
            and target["scope"] == row["scope"]
            and fingerprint(Path(target["path"]))[1] == digest,
            "正式副本已改变",
        )
    elif row["rebuild"]:
        recipe, version = json.loads(row["rebuild"])
        check(fingerprint(Path(recipe))[1] == version, "重建依据已改变")
    else:
        raise ValueError("缺失恢复依据")


def open_paths():
    result = subprocess.run(["lsof", "-nP", "-F", "n"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    check(result.returncode == 0, "无法核对活动文件")
    return {os.fsdecode(line[1:]) for line in result.stdout.splitlines() if line.startswith(b"n/")}


def receipt(db, row, op):
    db.execute(
        "INSERT INTO receipts VALUES (?,?,?,?,?,?)",
        (str(uuid.uuid4()), row["id"], op, now(), row["size"], row["reason"]),
    )


def resume_move(db, row, op, opened, to=None):
    """只有对应的显式变更命令可认领中断的操作，并重新检查当前引用。"""
    pending = row["status"].removeprefix("pending-")
    original = local_path(row["path"])
    holder = STORE / "quarantine" / row["id"]
    if op == "restore" and pending in ("purge", "restore"):
        check(os.path.lexists(holder) or pending == "restore", "隔离文件已清除；请用 purge 完成既有回执")
        if to:
            dest = local_path(to)
            check(
                not os.path.lexists(dest)
                and dest.parent.is_dir()
                and not db.execute(
                    "SELECT 1 FROM assets WHERE path=? AND id!=?", (str(dest), row["id"])
                ).fetchone(),
                "恢复目的地已占用",
            )
            if pending == "restore" and row["destination"]:
                prior = Path(row["destination"])
                check(
                    not os.path.lexists(prior)
                    or not os.path.lexists(holder)
                    or not os.path.samestat(prior.lstat(), holder.lstat()),
                    "原恢复操作已在目的地写入，请先完成该操作",
                )
            db.execute(
                "UPDATE assets SET status='pending-restore',destination=? WHERE id=?", (str(dest), row["id"])
            )
        elif pending == "purge":
            check(not os.path.lexists(original), "原位已有文件，请用 --to 另存")
            db.execute("UPDATE assets SET status='pending-restore',destination=NULL WHERE id=?", (row["id"],))
        db.commit()
        finish(db, by_key(db, row["id"]))
        return
    if pending == "quarantine" and op == "restore":
        # 隔离仅登记或硬链接已建时，取消并保留原位；移动完成时落账再恢复。
        if os.path.lexists(original):
            check(fingerprint(original) == (row["signature"], row["digest"]), "原件已变化，保留双方供核对")
            if os.path.lexists(holder):
                check(os.path.samestat(holder.lstat(), original.lstat()), "原位与隔离内容冲突")
                holder.unlink()
            db.execute("UPDATE assets SET status='restored',destination=NULL WHERE id=?", (row["id"],))
            receipt(db, row, "restore")
            db.commit()
            return
        check(fingerprint(holder) == (row["signature"], row["digest"]), "隔离内容需复核")
        db.execute("UPDATE assets SET status='pending-restore',destination=NULL WHERE id=?", (row["id"],))
        db.commit()
        finish(db, by_key(db, row["id"]))
        return
    check(op == pending, "请用原操作继续处理该项，或恢复中断的隔离")
    if pending == "quarantine":
        current = original if os.path.lexists(original) else holder
        check_eligible(
            db, row, current, opened, 2 if os.path.lexists(original) and os.path.lexists(holder) else 1
        )
    elif pending == "purge" and os.path.lexists(holder):
        age = datetime.now(timezone.utc) - datetime.fromisoformat(row["quarantined_at"])
        check(age.days >= 30 and not os.path.lexists(original), "恢复期或原路径状态已变化")
        check_eligible(db, row, holder, opened)
    finish(db, row)


def finish(db, row):
    op = row["status"].removeprefix("pending-")
    original = local_path(row["path"])
    holder = STORE / "quarantine" / row["id"]
    src = original if op == "quarantine" else holder
    dst = holder if op == "quarantine" else local_path(row["destination"] or original)
    if op == "purge":
        if os.path.lexists(src):
            check(fingerprint(src) == (row["signature"], row["digest"]), "隔离对象有变化")
            src.unlink()
    else:
        if os.path.lexists(src):
            check(fingerprint(src) == (row["signature"], row["digest"]), "对象发生变化")
            if not os.path.lexists(dst):
                # link 只在目的地不存在时创建，保留原 inode、ACL 与扩展属性；不跨卷复制。
                os.link(src, dst, follow_symlinks=False)
            check(os.path.samestat(src.lstat(), dst.lstat()), "恢复目的地已有其他文件或隔离身份冲突")
            src.unlink()
        check(fingerprint(dst) == (row["signature"], row["digest"]), "迁移结果不能核实")
    state = {"quarantine": "quarantined", "restore": "restored", "purge": "purged"}[op]
    db.execute(
        "UPDATE assets SET status=?,path=?,updated=?,quarantined_at=?,destination=NULL WHERE id=?",
        (
            state,
            str(dst) if op == "restore" else str(original),
            now(),
            now() if op == "quarantine" else None,
            row["id"],
        ),
    )
    receipt(db, row, op)
    db.commit()


def move(db, keys, op, to=None):
    opened = open_paths()
    out = []
    for key in dict.fromkeys(keys):
        row = by_key(db, key)
        path = Path(row["path"])
        holder = STORE / "quarantine" / row["id"]
        expected = {"quarantine": "quarantined", "restore": "restored", "purge": "purged"}[op]
        if row["status"].startswith("pending-"):
            resume_move(db, row, op, opened, to)
            out.append(row["id"])
            continue
        if row["status"] == expected:
            if op == "quarantine":
                check(
                    not os.path.lexists(path) and fingerprint(holder) == (row["signature"], row["digest"]),
                    "隔离结果与记录不一致",
                )
            elif op == "restore":
                check(fingerprint(path) == (row["signature"], row["digest"]), "已恢复文件发生变化")
            out.append(row["id"])
            continue
        if op == "quarantine":
            check(row["status"] in ("identified", "restored"), "资产状态不适用隔离")
            check_eligible(db, row, path, opened)
            check(
                path.stat().st_dev == holder.parent.stat().st_dev and not os.path.lexists(holder),
                "隔离目录不在同卷或目标已存在",
            )
        else:
            check(row["status"] == "quarantined", "仅可处理已隔离项")
            if op == "purge":
                age = datetime.now(timezone.utc) - datetime.fromisoformat(row["quarantined_at"])
                check(age.days >= 30, "尚在 30 天恢复期")
                check_eligible(db, row, holder, opened)
                check(not os.path.lexists(path), "原路径有新对象，请先人工复核")
            else:
                dest = local_path(to or path)
                check(
                    not os.path.lexists(dest)
                    and dest.parent.is_dir()
                    and dest.parent.stat().st_dev == holder.stat().st_dev,
                    "恢复位置被占用、缺失或跨卷",
                )
                check(
                    not db.execute(
                        "SELECT 1 FROM assets WHERE path=? AND id!=?", (str(dest), row["id"])
                    ).fetchone(),
                    "恢复路径属于已登记资产",
                )
        db.execute(
            "UPDATE assets SET status=?,destination=? WHERE id=?",
            ("pending-" + op, str(local_path(to)) if to else None, row["id"]),
        )
        db.commit()
        finish(db, by_key(db, row["id"]))
        out.append(row["id"])
    return {"action": op, "assetIds": out}


def publish(db):
    rows = db.execute(
        "SELECT a.*,t.status AS taskStatus FROM assets a JOIN tasks t ON a.task=t.task ORDER BY a.updated DESC,a.id"
    ).fetchall()
    referenced = set()
    for r in rows:
        if r["status"] != "purged":
            referenced.update(json.loads(r["refs"]))
            if r["canonical"]:
                referenced.add(r["canonical"])
    assets = []
    scopes = {r["id"]: r["scope"] for r in rows}
    for r in rows:
        status = r["status"]
        if (
            r["role"] == "temporary"
            and status in ("identified", "restored")
            and r["taskStatus"] == "closed"
            and not json.loads(r["knowledge"])
            and r["id"] not in referenced
        ):
            status = "candidate"
        assets.append(
            {
                "id": r["id"],
                "path": r["path"],
                "task": r["task"],
                "taskStatus": r["taskStatus"],
                "project": r["project"],
                "scope": r["scope"],
                "role": r["role"],
                "status": status,
                "sizeBytes": r["size"],
                "sha256": r["digest"],
                "reason": r["reason"],
                "knowledgeIds": json.loads(r["knowledge"]),
                "references": [
                    key
                    for key in dict.fromkeys(json.loads(r["refs"]) + ([r["canonical"]] if r["canonical"] else []))
                    if scopes.get(key) == r["scope"]
                ],
                "updatedAt": r["updated"],
                "versionHistory": json.loads(r["previous"]),
            }
        )
    by_id = {a["id"]: a for a in assets}
    for item in db.execute("SELECT * FROM duplicates ORDER BY group_id, asset, peer"):
        owner = by_id.get(item["asset"])
        peer = by_id.get(item["peer"])
        if (
            not owner
            or not peer
            or owner["scope"] != peer["scope"]
            or any(x["status"] in ("missing", "quarantined", "purged") for x in (owner, peer))
        ):
            continue
        review = owner.setdefault(
            "review",
            {"kind": "same-content", "reason": item["reason"], "relatedIds": [], "groupId": item["group_id"]},
        )
        review["relatedIds"].append(peer["id"])
    snapshot = {
        "schemaVersion": 1,
        "updatedAt": now(),
        "coverage": [json.loads(r[0]) for r in db.execute("SELECT entry FROM coverage ORDER BY id")],
        "assets": assets,
        "receipts": [
            {
                "id": r["id"],
                "assetId": r["asset"],
                "action": r["action"],
                "at": r["at"],
                "bytes": r["size"],
                "reason": r["reason"],
            }
            for r in db.execute("SELECT * FROM receipts ORDER BY at DESC,rowid DESC")
        ],
        "rules": RULES,
    }
    manual = Path(__file__).resolve().parents[1] / "docs/file-knowledge-governance.md"
    reg = db.execute(
        "SELECT id FROM assets WHERE path=? AND role IN ('delivery','evidence','original') AND status NOT IN ('missing','purged','quarantined')",
        (str(manual),),
    ).fetchone()
    snapshot["rules"] = dict(RULES, documentAssetId=reg[0] if reg else None)
    fd, temp = tempfile.mkstemp(dir=STORE)
    try:
        with os.fdopen(fd, "w") as out:
            json.dump(snapshot, out, ensure_ascii=False, separators=(",", ":"))
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, STORE / "dashboard.json")
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("discover", help="只读发现桌面、下载、任务工作区与交付物，刷新容量覆盖")
    d.add_argument("--baseline", type=Path, help="导入现有全机盘点 CSV（保留采样时间）")
    sub.add_parser("review", help="复核同任务交付副本、桌面与下载中相同内容文件，仅标记待判")
    d = sub.add_parser("register", help="按用途登记文件或目录树")
    d.add_argument("path")
    d.add_argument("--tree", action="store_true")
    for arg in ["task", "project", "reason"]:
        d.add_argument("--" + arg, required=True)
    d.add_argument("--scope", choices=["personal", "work"], default="personal")
    d.add_argument("--role", choices=ROLES, required=True)
    d.add_argument("--duplicate-of", help="已登记正式副本的 ID 或路径")
    d.add_argument("--rebuild-from", help="可复现生成步骤的本地文件")
    d = sub.add_parser("link", help="登记知识引用，或记录该文件依赖哪个已登记资产")
    d.add_argument("asset")
    g = d.add_mutually_exclusive_group(required=True)
    g.add_argument("--knowledge")
    g.add_argument("--uses")
    for act in ["close", "reopen"]:
        sub.add_parser(act, help="更新任务状态").add_argument("task")
    d = sub.add_parser("preview", help="以当前引用、占用、内容身份验证清理候选")
    d.add_argument("--task")
    d.add_argument("--ids", nargs="+")
    d = sub.add_parser("list", help="按任务、批次或资产状态读取清单")
    d.add_argument("--batch")
    d.add_argument("--task")
    d.add_argument("--status")
    for act in ["quarantine", "restore", "purge"]:
        d = sub.add_parser(
            act,
            help={
                "quarantine": "按稳定 ID 或路径同卷隔离",
                "restore": "恢复隔离文件并保护新文件",
                "purge": "复核并永久清除到期隔离文件",
            }[act],
        )
        d.add_argument("assets", nargs="*" if act == "restore" else "+")
        if act in ("quarantine", "restore"):
            d.add_argument("--batch", help="隔离时为本批固定命名；恢复时按已登记批次取回")
        if act == "restore":
            d.add_argument("--to", help="原路径被占用时的同卷空闲位置")
    return p


def execute(db, a):
    if a.cmd == "discover":
        return discover(db, a.baseline)
    if a.cmd == "review":
        from file_governance_review import review_files

        return review_files(db, HOME, CODEX, traversed, register_one, fingerprint, now)
    if a.cmd == "register":
        path = local_path(a.path)
        check(
            not a.tree or (path.is_dir() and a.role != "temporary"),
            "目录登记须使用非临时角色，每个清理候选需分别核对",
        )
        paths = traversed(path) if a.tree else [path]
        return {
            "assetIds": [
                register_one(db, p, a.task, a.project, a.scope, a.role, a.reason, a.duplicate_of, a.rebuild_from)
                for p in paths
            ]
        }
    if a.cmd in ("close", "reopen"):
        check(db.execute("SELECT 1 FROM tasks WHERE task=?", (a.task,)).fetchone(), "未登记任务")
        db.execute("UPDATE tasks SET status=? WHERE task=?", ("closed" if a.cmd == "close" else "open", a.task))
        return {"task": a.task, "status": task_status(db, a.task)}
    if a.cmd == "link":
        r = by_key(db, a.asset)
        check(r["status"] != "purged", "永久清除的文件不能作为新证据")
        field = "knowledge" if a.knowledge else "refs"
        item = a.knowledge
        if not a.knowledge:
            target = by_key(db, a.uses)
            check(
                target["status"] != "purged" and target["scope"] == r["scope"] and target["id"] != r["id"],
                "引用目标已清除、跨范围或自引用",
            )
            item = target["id"]
        values = json.loads(r[field])
        if item not in values:
            values.append(item)
            db.execute(
                "UPDATE assets SET " + field + "=?,updated=? WHERE id=?", (json.dumps(values), now(), r["id"])
            )
        return {"assetId": r["id"], field: values}
    if a.cmd == "preview":
        opened = open_paths()
        items = []
        rows = (
            [by_key(db, k) for k in a.ids]
            if a.ids
            else db.execute(
                "SELECT * FROM assets WHERE role='temporary' AND status NOT IN ('quarantined','purged')"
            )
        )
        for r in rows:
            if a.task and a.task != r["task"]:
                continue
            try:
                check_eligible(db, r, Path(r["path"]), opened)
                eligible = True
                why = r["reason"]
            except (OSError, ValueError) as exc:
                eligible = False
                why = str(exc)
            items.append(
                {"id": r["id"], "path": r["path"], "eligible": eligible, "reason": why, "sizeBytes": r["size"]}
            )
        return {"items": items, "eligibleBytes": sum(x["sizeBytes"] for x in items if x["eligible"])}
    if a.cmd == "list":
        query = "SELECT id,path,task,scope,role,status,size AS sizeBytes,reason FROM assets"
        filters = []
        values = []
        for field, value in [("task", a.task), ("status", a.status)]:
            if value:
                filters.append(field + "=?")
                values.append(value)
        if a.batch:
            filters.append("id IN (SELECT asset FROM batches WHERE batch=?)")
            values.append(a.batch)
        query += (" WHERE " + " AND ".join(filters)) if filters else ""
        items = [dict(r) for r in db.execute(query + " ORDER BY path", values)]
        return {"count": len(items), "items": items}
    dest = getattr(a, "to", None)
    batch = getattr(a, "batch", None)
    if a.cmd == "restore" and batch:
        check(not a.assets, "恢复时选择批次或具体文件")
        a.assets = [r[0] for r in db.execute("SELECT asset FROM batches WHERE batch=? ORDER BY asset", (batch,))]
    check(a.assets, "未选择文件或批次为空")
    check(not dest or len(a.assets) == 1, "另存路径仅适用于单文件")
    if a.cmd == "quarantine" and batch:
        check(len(batch) <= 120 and batch.strip() == batch, "批次名称无效")
        new = set(by_key(db, k)["id"] for k in a.assets)
        old = set(r[0] for r in db.execute("SELECT asset FROM batches WHERE batch=?", (batch,)))
        check(not old or old == new, "批次已固定，不能改变成员")
        db.executemany("INSERT OR IGNORE INTO batches VALUES(?,?)", [(batch, key) for key in new])
    return move(db, a.assets, a.cmd, dest)


if __name__ == "__main__":
    try:
        args = parser().parse_args()
        with database() as connection:
            result = execute(connection, args)
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error) as err:
        sys.exit(str(err))
