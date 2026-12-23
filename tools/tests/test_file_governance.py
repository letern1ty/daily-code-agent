"""临时目录内覆盖文件归档状态、引用、异常恢复和权限边界。"""

import json
import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import file_governance as fg
import file_governance_capacity as cap


class GovernanceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name).resolve()
        self.codex = home / "Documents/Codex"
        self.store = home / "private-index"
        for change in [
            patch.object(fg, "HOME", home),
            patch.object(fg, "CODEX", self.codex),
            patch.object(fg, "STORE", self.store),
            patch.object(cap, "refresh_capacity", lambda db: None),
            patch.object(fg, "open_paths", return_value=set()),
        ]:
            change.start()
            self.addCleanup(change.stop)
        self.task = "2026-01-15/task"
        self.original = self.codex / self.task / "work" / "result.png"
        self.keep = self.codex / self.task / "outputs" / "delivery.png"
        for f in (self.original, self.keep):
            f.parent.mkdir(parents=True)
            f.write_bytes(b"original")
        self.keep_id = self.register(self.keep, "delivery")
        self.asset = self.register(self.original, "temporary", "--duplicate-of", self.keep_id)
        self.command("close", self.task)
        self.holder = self.store / "quarantine" / self.asset

    def command(self, *args):
        with fg.database() as db:
            return fg.execute(db, fg.parser().parse_args(list(map(str, args))))

    def register(self, p, role, *options):
        return self.command(
            "register", p, "--reason", "测试", "--project", "项目", "--task", self.task, "--role", role, *options
        )["assetIds"][0]

    def row(self):
        with fg.database() as db:
            return dict(fg.by_key(db, self.asset))

    def sql(self, command, *values):
        with fg.database() as db:
            db.execute(command, values)

    def test_review_dispositions_follow_the_file_versions(self):
        from file_governance_review import decision_stamp

        result = self.command("review")
        self.assertEqual(result["matched"], 1)
        with fg.database() as db:
            group = db.execute("SELECT group_id FROM duplicates WHERE asset=?", (self.asset,)).fetchone()[0]
            decision = {"decision": "keep", "group": group, "reason": "来源依赖",
                        "source": decision_stamp(db, self.asset), "peer": decision_stamp(db, self.keep_id)}
            db.execute("INSERT INTO review_state VALUES (?,?)", ("same-content-decisions",
                       json.dumps({self.asset: {self.keep_id: decision}})))
        self.assertEqual(self.command("review")["matched"], 0)
        self.command("reopen", self.task)
        self.assertEqual(self.command("review")["matched"], 1)

    def test_closeout_quarantine_restore_and_expiration(self):
        self.assertEqual(self.command("preview")["eligibleBytes"], len(b"original"))
        self.command("quarantine", self.asset)
        self.command("quarantine", self.asset)
        self.assertFalse(self.original.exists())
        self.assertEqual(self.holder.read_bytes(), self.keep.read_bytes())
        with self.assertRaisesRegex(ValueError, "恢复期"):
            self.command("purge", self.asset)
        self.original.write_bytes(b"new file")
        with self.assertRaisesRegex(ValueError, "恢复位置"):
            self.command("restore", self.asset)
        alternative = self.original.with_name("recovered.png")
        self.command("restore", self.asset, "--to", alternative)
        self.assertEqual(self.original.read_bytes(), b"new file")
        self.assertEqual(alternative.read_bytes(), b"original")
        self.command("quarantine", self.asset)
        self.sql("UPDATE assets SET quarantined_at='2020-01-01T00:00:00+00:00' WHERE id=?", self.asset)
        self.command("purge", self.asset)
        self.assertFalse(self.holder.exists())
        self.assertEqual(self.row()["status"], "purged")
        self.assertEqual(self.keep.read_bytes(), b"original")

    def test_fixed_batch_listing_and_restore(self):
        self.command("quarantine", "--batch", "已交付任务", self.asset)
        self.assertEqual(self.command("list", "--batch", "已交付任务")["items"][0]["id"], self.asset)
        self.command("restore", "--batch", "已交付任务")
        self.assertEqual(self.original.read_bytes(), b"original")
        with self.assertRaisesRegex(ValueError, "不能改变成员"):
            self.command("quarantine", "--batch", "已交付任务", self.asset, self.keep_id)

    def test_references_and_live_file_block(self):
        with patch.object(fg, "open_paths", return_value={str(self.original)}):
            with self.assertRaisesRegex(ValueError, "使用中"):
                self.command("quarantine", self.asset)
        self.command("link", self.keep_id, "--uses", self.asset)
        with self.assertRaisesRegex(ValueError, "引用"):
            self.command("quarantine", self.asset)
        self.command("link", self.asset, "--knowledge", "chroma:bugs:roundtrip")
        self.assertEqual(self.command("preview")["eligibleBytes"], 0)

    def test_new_reference_after_isolation_blocks_purge(self):
        self.command("quarantine", self.asset)
        self.sql("UPDATE assets SET quarantined_at='2020-01-01T00:00:00+00:00' WHERE id=?", self.asset)
        self.command("link", self.asset, "--knowledge", "pilot:case")
        with self.assertRaisesRegex(ValueError, "引用"):
            self.command("purge", self.asset)
        self.assertTrue(self.holder.exists())

    def test_modified_candidate_and_changed_canonical_block(self):
        self.keep.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "正式副本"):
            self.command("quarantine", self.asset)
        self.keep.write_bytes(b"original")
        self.original.write_bytes(b"other version")
        self.command("discover")
        self.assertEqual(self.row()["status"], "changed")
        self.assertEqual(self.command("preview")["eligibleBytes"], 0)
        self.register(self.original, "work")
        self.assertEqual(len(json.loads(self.row()["previous"])), 1)

    def test_read_commands_do_not_finish_partial_mutations(self):
        self.sql("UPDATE assets SET status='pending-quarantine' WHERE id=?", self.asset)
        os.link(self.original, self.holder)
        self.command("discover")
        self.command("preview")
        self.assertTrue(self.original.exists() and self.holder.exists())
        self.command("link", self.asset, "--knowledge", "pilot:new")
        with self.assertRaisesRegex(ValueError, "引用"):
            self.command("quarantine", self.asset)
        self.command("restore", self.asset)
        self.assertTrue(self.original.exists())
        self.assertFalse(self.holder.exists())

    def test_interrupted_purge_and_reopen(self):
        self.command("quarantine", self.asset)
        self.sql(
            "UPDATE assets SET status='pending-purge',quarantined_at='2020-01-01T00:00:00+00:00' WHERE id=?",
            self.asset,
        )
        self.command("reopen", self.task)
        self.command("discover")
        self.assertTrue(self.holder.exists())
        with self.assertRaisesRegex(ValueError, "任务未关闭"):
            self.command("purge", self.asset)
        self.command("restore", self.asset)
        self.assertEqual(self.original.read_bytes(), b"original")

    def test_symlink_and_unmanaged_locations(self):
        link = self.original.with_name("alias.png")
        link.symlink_to(self.keep)
        with self.assertRaisesRegex(ValueError, "符号链接"):
            self.register(link, "temporary", "--duplicate-of", self.keep_id)
        with self.assertRaisesRegex(ValueError, "受保护文件"):
            self.register(self.keep, "temporary", "--duplicate-of", self.asset)
        outside = self.store.parent / "Downloads/source.png"
        outside.parent.mkdir()
        outside.write_bytes(b"original")
        with self.assertRaisesRegex(ValueError, "受管"):
            self.register(outside, "temporary", "--duplicate-of", self.keep_id)

    def test_live_knowledge_reference_and_offline_guard(self):
        src = fg.HOME / ".hupu-kb/chroma_db/chroma.sqlite3"
        src.parent.mkdir(parents=True)
        with sqlite3.connect(src) as knowledge:
            knowledge.execute("CREATE TABLE embedding_metadata(string_value TEXT)")
            knowledge.execute(
                "INSERT INTO embedding_metadata VALUES (?)", ("~/" + str(self.original.relative_to(fg.HOME)),)
            )
        self.command("discover")
        self.assertEqual(self.command("preview")["eligibleBytes"], 0)
        with self.assertRaisesRegex(ValueError, "知识来源"):
            self.command("quarantine", self.asset)
        src.unlink()
        with self.assertRaisesRegex(ValueError, "暂不可读取"):
            self.command("quarantine", self.asset)

    def test_review_is_scoped_non_destructive_and_invalidated(self):
        same = self.original.with_name("other-preview.png")
        same.write_bytes(self.original.read_bytes())
        cross = self.original.with_name("work-scope.png")
        cross.write_bytes(self.original.read_bytes())
        cross_id = self.register(cross, "evidence", "--scope", "work")
        self.command("review")
        with fg.database() as db:
            other = fg.by_key(db, str(same))
            self.assertEqual(other["role"], "work")
        snapshot = json.loads((self.store / "dashboard.json").read_text())
        rows = {r["id"]: r for r in snapshot["assets"]}
        self.assertEqual(rows[other["id"]]["review"]["relatedIds"], [self.keep_id])
        self.assertNotIn("review", rows[cross_id])
        with self.assertRaisesRegex(ValueError, "不适用隔离"):
            self.command("quarantine", other["id"])
        self.keep.write_bytes(b"changed")
        self.command("discover")
        snapshot = json.loads((self.store / "dashboard.json").read_text())
        self.assertFalse(any("review" in row for row in snapshot["assets"]))
        self.keep.write_bytes(b"original")
        self.command("review")
        same.write_bytes(b"new")
        self.register(same, "work")
        snapshot = json.loads((self.store / "dashboard.json").read_text())
        self.assertFalse(any("review" in r for r in snapshot["assets"] if r["id"] == other["id"]))

    def test_rename_preserves_identity_and_link(self):
        self.command("link", self.asset, "--knowledge", "chroma:notes:keep")
        new = self.original.with_name("renamed.png")
        self.original.rename(new)
        self.command("discover")
        self.assertEqual(self.row()["path"], str(new))
        self.assertEqual(json.loads(self.row()["knowledge"]), ["chroma:notes:keep"])
        self.assertEqual(self.command("preview")["eligibleBytes"], 0)
        self.assertEqual((self.store / "dashboard.json").stat().st_mode & 0o777, 0o600)

    def test_scope_boundary_and_metadata_only(self):
        work = self.keep.with_name("work-note.md")
        work.write_text("work evidence")
        work_id = self.register(work, "evidence", "--scope", "work")
        with self.assertRaisesRegex(ValueError, "跨范围"):
            self.command("link", work_id, "--uses", self.asset)
        unknown = self.store.parent / "Downloads/unknown.pdf"
        unknown.parent.mkdir()
        unknown.write_bytes(b"opaque")
        self.command("discover")
        with fg.database() as db:
            row = fg.by_key(db, str(unknown))
            self.assertEqual((row["role"], row["scope"], row["digest"]), ("unclassified", "personal", None))
        with self.assertRaisesRegex(ValueError, "临时文件|不适用隔离"):
            self.command("quarantine", str(unknown))


if __name__ == "__main__":
    unittest.main()
