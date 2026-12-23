"""按来源分组比对相同字节，并核对既有知识库显式引用。"""

import hashlib
import json
import sqlite3
from collections import defaultdict

DOC_MEDIA = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".pptx", ".docx", ".pdf", ".mp4", ".xlsx"}
MAX_HASH_BYTES = 200 * 1024 * 1024


def decision_stamp(db, asset_id):
    row = db.execute(
        "SELECT a.id,a.path,a.signature,a.scope,a.role,a.status,a.knowledge,a.refs,a.canonical,t.status "
        "FROM assets a JOIN tasks t ON a.task=t.task WHERE a.id=?", (asset_id,),
    ).fetchone()
    if row is None:
        return None
    return hashlib.sha256(json.dumps(list(row), ensure_ascii=False).encode()).hexdigest()


def review_files(db, home, codex, walk, register, fingerprint, now):
    """只生成待复核关系，文件角色、任务状态和隔离权限保持各自原值。"""
    digest_by_identity = {}
    findings = set()
    sources = defaultdict(int)
    previous = db.execute("SELECT value FROM review_state WHERE name='same-content-decisions'").fetchone()
    decisions = json.loads(previous[0]) if previous else {}

    def digest(path):
        st = path.lstat()
        key = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
        if key not in digest_by_identity:
            digest_by_identity[key] = fingerprint(path)[1]
        return digest_by_identity[key]

    def usable(path, media):
        st = path.lstat()
        return (
            0 < st.st_size <= MAX_HASH_BYTES
            and st.st_nlink == 1
            and (not media or path.suffix.lower() in DOC_MEDIA)
        )

    def record(left, right, version, task, official):
        a = register(
            db, left, task, task, "personal", "work" if official else "unclassified", "原位待复核", explicit=False
        )
        b = register(
            db,
            right,
            task,
            task,
            "personal",
            "delivery" if official else "unclassified",
            "原位待复核",
            explicit=False,
        )
        active = db.execute(
            "SELECT scope FROM assets WHERE id IN (?,?) AND status NOT IN ('purged','quarantined','changed','missing') AND status NOT LIKE 'pending-%'",
            (a, b),
        ).fetchall()
        if len(active) != 2 or active[0][0] != active[1][0]:
            return
        reason = (
            "工作副本与同任务交付件的完整 SHA-256 一致，引用及用途待复核。"
            if official
            else "桌面或下载目录内文件完整 SHA-256 一致，归属及保留版本待复核。"
        )
        group = hashlib.sha256((active[0][0] + "|" + version).encode()).hexdigest()[:24]
        prior = decisions.get(a, {}).get(b)
        if prior and prior["group"] == group and prior["source"] == decision_stamp(db, a) and prior["peer"] == decision_stamp(db, b):
            if prior["decision"] == "keep":
                return
            if prior["decision"] == "ask":
                reason = prior["reason"]
        findings.add((a, b, group, reason))
        sources["任务工作副本" if official else "桌面和下载"] += 1

    for task in sorted(codex.glob("????-??-??/*")):
        if task.is_symlink() or not (task / "outputs").is_dir() or not (task / "work").is_dir():
            continue
        sizes = defaultdict(list)
        for delivery in walk(task / "outputs", 4):
            if usable(delivery, True):
                sizes[delivery.stat().st_size].append(delivery)
        for copy in walk(task / "work", 4):
            try:
                if not usable(copy, True) or copy.stat().st_size not in sizes:
                    continue
                version = digest(copy)
                for dst in sizes[copy.stat().st_size]:
                    if digest(dst) == version:
                        record(copy, dst, version, str(task.relative_to(codex)), True)
                        break
            except (FileNotFoundError, PermissionError):
                continue

    sized = defaultdict(list)
    for root in (home / "Desktop", home / "Downloads"):
        for file in walk(root, 0):
            if usable(file, False):
                sized[file.stat().st_size].append(file)
    for paths in sized.values():
        if len(paths) < 2:
            continue
        groups = defaultdict(list)
        for file in paths:
            try:
                groups[digest(file)].append(file)
            except (OSError, ValueError):
                continue
        for version, group in groups.items():
            if len(group) < 2:
                continue
            # 各成员都标待判；首项只作比对参照，不指定哪一份能清理。
            for i, file in enumerate(group):
                record(file, group[1] if i == 0 else group[0], version, "桌面和下载", False)
    db.execute("DELETE FROM duplicates")
    db.executemany("INSERT INTO duplicates(asset,peer,group_id,reason) VALUES (?,?,?,?)", sorted(findings))
    summary = {
        "matched": len(findings),
        "bySource": dict(sources),
        "upperFileBytes": MAX_HASH_BYTES,
        "reviewedAt": now(),
    }
    db.execute(
        "INSERT OR REPLACE INTO review_state VALUES (?,?)",
        ("same-content", json.dumps(summary, ensure_ascii=False)),
    )
    return summary


def knowledge_sources(db, home):
    paths = [
        home / ".hupu-kb/chroma_db/chroma.sqlite3",
        home / "personal/daily-code-agent/.data/knowledge-pilot/state.json",
    ]
    for source in paths:
        if source.exists():
            db.execute("INSERT OR IGNORE INTO known_sources VALUES (?)", (str(source),))
    return paths


def has_knowledge_reference(db, home, path):
    """从所有者的只读当前源核对路径；既已接入的源缺失或出错会阻断回收。"""
    chroma, pilot = knowledge_sources(db, home)
    variants = [str(path)]
    if home in path.parents:
        variants.append("~/" + str(path.relative_to(home)))
    for source in (chroma, pilot):
        if not source.exists():
            if db.execute("SELECT 1 FROM known_sources WHERE path=?", (str(source),)).fetchone():
                raise ValueError("知识来源暂不可读取，保留文件")
            continue
        if source == chroma:
            conn = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)
            try:
                conn.execute("PRAGMA query_only=ON")
                if any(
                    conn.execute(
                        "SELECT 1 FROM embedding_metadata WHERE instr(string_value,?)>0 LIMIT 1", (entry,)
                    ).fetchone()
                    for entry in variants
                ):
                    return True
            finally:
                conn.close()
        else:
            state = json.loads(source.read_text())
            if state.get("version") != 1 or not isinstance(state.get("items"), list):
                raise ValueError("知识来源版本待核")
            if any(
                any(entry in json.dumps(item, ensure_ascii=False) for entry in variants)
                for item in state["items"]
            ):
                return True
    return False
