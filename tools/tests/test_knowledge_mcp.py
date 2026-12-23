"""全部数据位于临时目录；通过真实SDK和独立Node worker验证边界。"""
from __future__ import annotations
import asyncio
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

REPO = Path(__file__).resolve().parents[2]
SERVER = REPO / "tools" / "knowledge_mcp.py"
spec = importlib.util.spec_from_file_location("knowledge_mcp", SERVER)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
NODE = shutil.which("node")

def fixture(root: Path):
    data = root / "data"
    runtime = data / "knowledge-runtime"
    runtime.mkdir(parents=True)
    registry = {"version": 1, "revision": 1, "enabled": True, "rollout": "pilot", "projects": [
        {"project": "work-app", "scope": "work", "roots": [str(root / "work")], "reason": "受控工作项目"},
        {"project": "personal-topic", "scope": "personal", "roots": [], "reason": "受控个人主题"},
    ], "sources": [{"sessionId": "admin-source", "project": "work-app", "reason": "ADMIN_SOURCE_DO_NOT_EXPOSE",
                    "registeredAt": "2026-10-23T00:00:00Z"}]}
    (runtime / "registry.json").write_text(json.dumps(registry), encoding="utf-8")
    db = root / "isolated.sqlite3"
    conn = sqlite3.connect(db)
    conn.executescript("""
        CREATE TABLE collections(id TEXT PRIMARY KEY,name TEXT);
        CREATE TABLE segments(id TEXT PRIMARY KEY,collection TEXT,scope TEXT);
        CREATE TABLE embeddings(id INTEGER PRIMARY KEY,segment_id TEXT,embedding_id TEXT);
        CREATE TABLE embedding_metadata(id INTEGER,key TEXT,string_value TEXT,int_value INTEGER,float_value REAL,bool_value INTEGER);
    """)
    conn.execute("INSERT INTO collections VALUES('c','decisions')")
    conn.execute("INSERT INTO segments VALUES('s','c','METADATA')")
    records = [
        ("work", "告警队列旧方案", {"scope": "work", "project": "work-app", "status": "active"}),
        ("personal", "私人队列预算_PRIVATE_BODY", {"scope": "personal", "project": "personal-topic", "status": "active"}),
        ("missing-scope", "未核验队列_MISSING_SCOPE", {"project": "work-app", "status": "active"}),
        ("wrong-scope", "错误分域队列_WRONG_SCOPE", {"scope": "personal", "project": "work-app", "status": "active"}),
        ("archived", "归档队列_ARCHIVED", {"scope": "work", "project": "work-app", "status": "archived"}),
        ("invalidated", "失效队列_INVALID", {"scope": "work", "project": "work-app", "status": "active", "invalidAt": "2026-10-01"}),
    ]
    for index, (ident, document, metadata) in enumerate(records, 1):
        conn.execute("INSERT INTO embeddings VALUES(?,?,?)", (index, "s", ident))
        for key, value in {"chroma:document": document, **metadata}.items():
            conn.execute("INSERT INTO embedding_metadata VALUES(?,?,?,NULL,NULL,NULL)", (index, key, value))
    conn.commit()
    conn.close()
    return data, db

def decoded(result):
    text = "".join(block.text for block in result.content if getattr(block, "type", None) == "text")
    return json.loads(text)

class BridgeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="knowledge-mcp-test-")
        self.root = Path(self.temp.name)
        self.data, self.db = fixture(self.root)
        self.vault = self.root / "selected-vault"

    async def asyncTearDown(self):
        self.temp.cleanup()

    async def test_explicit_paths_and_no_shell_parameter(self):
        for data, db in [("", str(self.db)), ("relative", str(self.db)), (str(self.data), "/")]:
            with self.assertRaises(ValueError):
                module.WorkerBridge(data, db, str(self.vault))
        for vault in ("", "relative", "/"):
            with self.assertRaises(ValueError):
                module.WorkerBridge(str(self.data), str(self.db), vault)
        result = subprocess.run([sys.executable, str(SERVER), "--data-dir", str(self.data)],
                                capture_output=True, check=False, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("--db-path", result.stderr)
        for scope in ("", "shared", "WORK", True, ["work"]):
            with self.assertRaises(ValueError):
                module.WorkerBridge(str(self.data), str(self.db), str(self.vault), node=NODE, allowed_scope=scope)
        invalid_scope = subprocess.run([sys.executable, str(SERVER), "--data-dir", str(self.data),
            "--db-path", str(self.db), "--vault-path", str(self.vault), "--node", NODE, "--allowed-scope", "shared"],
            capture_output=True, check=False, text=True)
        self.assertEqual(invalid_scope.returncode, 2)
        self.assertIn("--allowed-scope", invalid_scope.stderr)
        for project in ("", " work-app", "work-app ", "work\napp", "work\rapp", "work\0app", "a" * 201, True, ["work-app"]):
            with self.subTest(project=project), self.assertRaises(ValueError):
                module.WorkerBridge(str(self.data), str(self.db), str(self.vault), node=NODE,
                                    allowed_scope="work", allowed_project=project)
        with self.assertRaises(ValueError):
            module.WorkerBridge(str(self.data), str(self.db), str(self.vault), node=NODE, allowed_project="work-app")
        invalid_project = subprocess.run([sys.executable, str(SERVER), "--data-dir", str(self.data),
            "--db-path", str(self.db), "--vault-path", str(self.vault), "--node", NODE, "--allowed-project", "work-app"],
            capture_output=True, check=False, text=True)
        self.assertEqual(invalid_project.returncode, 2)

    async def test_fixed_project_rejects_before_node_and_preserves_callers_arguments(self):
        bridge = module.WorkerBridge(str(self.data), str(self.db), str(self.vault),
            command=("/not-a-real-worker-command",), allowed_scope="work", allowed_project="work-app")
        for operation in ("context", "feedback"):
            request = {"scope": "work", "project": "another-app", "allowed_project": "another-app"}
            before = dict(request)
            with self.assertRaises(module.WorkerFailure) as failure:
                await bridge.invoke(operation, request)
            self.assertEqual(failure.exception.code, "PROJECT_NOT_ALLOWED")
            self.assertEqual(request, before)
        request = {"scope": "work", "query": "队列"}
        bridge = module.WorkerBridge(str(self.data), str(self.db), str(self.vault),
            command=self.fake_command("echo"), allowed_scope="work", allowed_project="work-app")
        self.assertEqual((await bridge.invoke("context", request))["marker"], "队列")
        self.assertEqual(request, {"scope": "work", "query": "队列"})

    async def test_health_is_read_and_hides_admin_sources(self):
        bridge = module.WorkerBridge(str(self.data), str(self.db), str(self.vault), node=NODE)
        result = await bridge.invoke("health", {})
        self.assertEqual(result["registry"]["projectCount"], 2)
        self.assertEqual(result["retrieval"], "lexical")
        self.assertEqual(result["accessScope"], {"mode": "unbound", "scope": None})
        self.assertNotIn("ADMIN_SOURCE", json.dumps(result))
        self.assertNotIn("sources", json.dumps(result))
        self.assertNotIn("work-app", json.dumps(result))
        (self.data / "knowledge-runtime" / "registry.json").write_text("{ADMIN_SECRET", encoding="utf-8")
        with self.assertRaises(module.WorkerFailure) as failure:
            await bridge.invoke("health", {})
        self.assertEqual(failure.exception.code, "REGISTRY_UNAVAILABLE")
        self.assertNotIn("ADMIN_SECRET", failure.exception.message)

    def fake_command(self, mode: str):
        path = self.root / ("fake_" + mode + ".py")
        path.write_text("""
import json,os,subprocess,sys,time
request=json.load(sys.stdin)
mode=sys.argv[1]
if mode=='timeout':
 child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)'])
 with open(sys.argv[2],'w') as output:json.dump([os.getpid(),child.pid],output)
 time.sleep(30)
if mode=='crash':sys.exit(17)
if mode=='flood':
 sys.stdout.write('x'*200000)
 sys.stdout.flush()
 time.sleep(2)
elif mode=='mismatch':print(json.dumps({'id':'wrong','ok':True,'result':{}}))
elif mode=='noisy':
 print('unstructured startup line')
 print(json.dumps({'id':request['id'],'ok':True,'result':{}}))
else:
 time.sleep(0.03)
 print(json.dumps({'id':request['id'],'ok':True,'result':{'marker':request['arguments'].get('query')}}))
""", encoding="utf-8")
        return (sys.executable, "-B", str(path), mode, str(self.root / "worker-pids.json"))

    async def test_worker_timeout_crash_output_limit_and_malformed_response(self):
        for mode, expected in [("timeout", "WORKER_TIMEOUT"), ("crash", "INVALID_WORKER_RESPONSE"),
                               ("flood", "OUTPUT_LIMIT"), ("mismatch", "INVALID_WORKER_RESPONSE"),
                               ("noisy", "INVALID_WORKER_RESPONSE")]:
            with self.subTest(mode=mode):
                bridge = module.WorkerBridge(str(self.data), str(self.db), str(self.vault), command=self.fake_command(mode),
                                             timeout=0.15 if mode == "timeout" else 2, output_limit=4096)
                with self.assertRaises(module.WorkerFailure) as failure:
                    await asyncio.wait_for(bridge.invoke("context", {"scope": "work", "query": "x"}), timeout=5)
                self.assertEqual(failure.exception.code, expected)
                if mode == "timeout":
                    pids = json.loads((self.root / "worker-pids.json").read_text())
                    for pid in pids:
                        for _ in range(20):
                            status = subprocess.run(["/bin/ps", "-p", str(pid), "-o", "stat="], capture_output=True, text=True, check=False)
                            if not status.stdout.strip():
                                break
                            await asyncio.sleep(0.05)
                        self.assertEqual(status.stdout.strip(), "", "超时后不应遗留请求或后代进程")

    async def test_concurrent_requests_cannot_mix_ids_or_outputs(self):
        bridge = module.WorkerBridge(str(self.data), str(self.db), str(self.vault), command=self.fake_command("echo"), concurrency=2)
        results = await asyncio.gather(*(bridge.invoke("context", {"scope": "work", "query": str(i)}) for i in range(8)))
        self.assertEqual([r["marker"] for r in results], [str(i) for i in range(8)])

class StdioTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="knowledge-mcp-stdio-")
        self.root = Path(self.temp.name)
        self.data, self.db = fixture(self.root)
        self.vault = self.root / "selected-vault"
        self.db_hash = hashlib.sha256(self.db.read_bytes()).hexdigest()
        self.logs = tempfile.TemporaryFile(mode="w+")

    async def asyncTearDown(self):
        self.logs.close()
        self.temp.cleanup()

    def parameters(self, allowed_scope=None, allowed_project=None):
        arguments = [
            "-B", str(SERVER), "--data-dir", str(self.data), "--db-path", str(self.db), "--vault-path", str(self.vault), "--node", NODE,
            "--timezone", "Asia/Shanghai",
        ]
        if allowed_scope is not None:
            arguments += ["--allowed-scope", allowed_scope]
        if allowed_project is not None:
            arguments += ["--allowed-project", allowed_project]
        return StdioServerParameters(command=sys.executable, args=arguments, env={"PYTHONDONTWRITEBYTECODE": "1"})

    async def with_session(self, action, allowed_scope=None, allowed_project=None):
        async with stdio_client(self.parameters(allowed_scope, allowed_project), errlog=self.logs) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                return await action(session)

    async def test_real_sdk_whitelist_scope_and_cross_process_feedback(self):
        initial = {}
        async def first(session):
            tools = await session.list_tools()
            self.assertEqual({t.name for t in tools.tools}, {"knowledge_context", "knowledge_feedback", "knowledge_health"})
            health = decoded(await session.call_tool("knowledge_health", {}))
            self.assertEqual(health["registry"]["projectCount"], 2)
            self.assertNotIn("ADMIN_SOURCE", json.dumps(health))
            outputs = await asyncio.gather(
                session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}),
                session.call_tool("knowledge_context", {"scope": "personal", "query": "队列"}),
                session.call_tool("knowledge_health", {}),
            )
            work, personal = decoded(outputs[0]), decoded(outputs[1])
            self.assertEqual([x["source"]["id"] for x in work["items"]], ["work"])
            self.assertEqual([x["source"]["id"] for x in personal["items"]], ["personal"])
            self.assertNotIn("PRIVATE_BODY", json.dumps(work))
            self.assertNotIn("MISSING_SCOPE", json.dumps(work))
            initial.update(work["items"][0])
            denied = await session.call_tool("knowledge_context", {"scope": "work", "query": "队列", "project": "personal-topic"})
            self.assertTrue(denied.isError)
            self.assertNotIn("PRIVATE_BODY", str(denied))
            raw = await session.call_tool("chroma_get_documents", {"collection_name": "decisions"})
            self.assertTrue(raw.isError)
            correction = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "utterance": "这条改成：告警队列采用新版限流",
                "targetId": initial["id"], "expectedRevision": initial["revision"]}))
            self.assertEqual(correction["status"], "applied")
        await self.with_session(first)

        async def second(session):
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "新版限流"}))
            item = current["items"][0]
            self.assertEqual(item["text"], "告警队列采用新版限流")
            self.assertEqual(item["verification"], "user_corrected")
            self.assertNotEqual(item["revision"], initial["revision"])
            conflict = await session.call_tool("knowledge_feedback", {"scope": "work", "utterance": "这条改成：旧版本覆盖",
                "targetId": initial["id"], "expectedRevision": initial["revision"]})
            self.assertTrue(conflict.isError)
            result = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "utterance": "忘记这条记录",
                "targetId": item["id"], "expectedRevision": item["revision"]}))
            self.assertEqual(result["status"], "applied")
        await self.with_session(second)

        async def third(session):
            result = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}))
            self.assertEqual(result["items"], [])
        await self.with_session(third)
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.db_hash)

    async def test_fixed_scope_rejects_cross_domain_reads_and_writes_before_worker_across_new_processes(self):
        overlay = self.data / "knowledge-context" / "overrides.json"
        async def allowed_work(session):
            health = decoded(await session.call_tool("knowledge_health", {}))
            self.assertEqual(health["accessScope"], {"mode": "fixed", "scope": "work"})
            self.assertNotIn("personal-topic", json.dumps(health))
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}))
            self.assertEqual([item["source"]["id"] for item in current["items"]], ["work"])
            item = current["items"][0]
            applied = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "targetId": item["id"],
                "expectedRevision": item["revision"], "utterance": "这条改成：工作域绑定后的新队列方案"}))
            self.assertEqual(applied["status"], "applied")
        await self.with_session(allowed_work, allowed_scope="work")
        overlay_before = overlay.read_bytes()
        async def denied_personal(session):
            for tool, arguments in [
                ("knowledge_context", {"scope": "personal", "query": "PRIVATE_BODY"}),
                ("knowledge_feedback", {"scope": "personal", "targetId": "chroma:decisions:personal",
                    "utterance": "这条改成：PRIVATE_UNAUTHORIZED_OVERWRITE", "allowed_scope": "personal"}),
            ]:
                result = await session.call_tool(tool, arguments)
                self.assertTrue(result.isError)
                rendered = "".join(block.text for block in result.content if getattr(block, "type", None) == "text")
                self.assertIn("SCOPE_NOT_ALLOWED", rendered)
                self.assertNotIn("PRIVATE_BODY", rendered)
                self.assertNotIn("PRIVATE_UNAUTHORIZED_OVERWRITE", rendered)
                self.assertEqual(overlay.read_bytes(), overlay_before)
                self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.db_hash)
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "绑定后的新队列"}))
            self.assertEqual(current["items"][0]["text"], "工作域绑定后的新队列方案")
        # 另一个全新MCP服务进程仍按启动绑定拒绝跨域，正常读取已有工作更正。
        await self.with_session(denied_personal, allowed_scope="work")
        self.assertEqual(overlay.read_bytes(), overlay_before)
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.db_hash)
        # 构造时注入的命令若会执行必定报错；错域先于子进程创建与工具参数覆写。
        bridge = module.WorkerBridge(str(self.data), str(self.db), str(self.vault),
            command=("/not-a-real-worker-command",), allowed_scope="work")
        for operation in ("context", "feedback"):
            with self.assertRaises(module.WorkerFailure) as failure:
                await bridge.invoke(operation, {"scope": "personal", "allowed_scope": "personal", "query": "PRIVATE_BODY"})
            self.assertEqual(failure.exception.code, "SCOPE_NOT_ALLOWED")
            self.assertNotIn("PRIVATE_BODY", failure.exception.message)

    async def test_fixed_project_across_processes_filters_same_scope_and_feedback_targets(self):
        # 正式试点只允许工作/个人各一个，不能为测试扩注册范围；原始库可含未登记的同域项目。
        connection = sqlite3.connect(self.db)
        connection.execute("INSERT INTO embeddings VALUES(99,'s','other-work')")
        for key, value in {"chroma:document": "队列_OTHER_WORK_BODY", "scope": "work", "project": "another-app", "status": "active"}.items():
            connection.execute("INSERT INTO embedding_metadata VALUES(99,?,?,NULL,NULL,NULL)", (key, value))
        connection.commit()
        connection.close()
        self.db_hash = hashlib.sha256(self.db.read_bytes()).hexdigest()
        overlay = self.data / "knowledge-context" / "overrides.json"

        async def first(session):
            health = decoded(await session.call_tool("knowledge_health", {}))
            self.assertEqual(health["accessScope"], {"mode": "fixed", "scope": "work", "project": "work-app"})
            self.assertNotIn("another-app", json.dumps(health))
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}))
            self.assertEqual([item["source"]["id"] for item in current["items"]], ["work"])
            self.assertNotIn("OTHER_WORK_BODY", str(current))
            self.assertNotIn("PRIVATE_BODY", str(current))
            item = current["items"][0]
            applied = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "targetId": item["id"],
                "expectedRevision": item["revision"], "utterance": "这条改成：可信项目默认绑定后的队列规则"}))
            self.assertEqual(applied["status"], "applied")

        await self.with_session(first, allowed_scope="work", allowed_project="work-app")
        overlay_before = overlay.read_bytes()

        async def second(session):
            for tool, arguments in [
                ("knowledge_context", {"scope": "work", "project": "another-app", "query": "队列"}),
                ("knowledge_feedback", {"scope": "work", "project": "another-app", "targetId": "chroma:decisions:other-work",
                    "utterance": "这条改成：越权正文", "allowed_project": "another-app"}),
            ]:
                denied = await session.call_tool(tool, arguments)
                self.assertTrue(denied.isError)
                self.assertIn("PROJECT_NOT_ALLOWED", str(denied))
                self.assertNotIn("OTHER_WORK_BODY", str(denied))
                self.assertEqual(overlay.read_bytes(), overlay_before)
            # 省略project仍使用可信绑定；提供其他项目的显式目标不能绕过Node的目标范围。
            denied_target = decoded(await session.call_tool("knowledge_feedback", {"scope": "work",
                "targetId": "chroma:decisions:other-work", "utterance": "这条改成：越权目标正文"}))
            self.assertNotEqual(denied_target["status"], "applied")
            self.assertEqual(overlay.read_bytes(), overlay_before)
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "默认绑定后的队列"}))
            item = current["items"][0]
            self.assertEqual(item["project"], "work-app")
            self.assertEqual(item["verification"], "user_corrected")
            forgotten = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "project": "work-app",
                "targetId": item["id"], "expectedRevision": item["revision"], "utterance": "忘记这条记录"}))
            self.assertEqual(forgotten["status"], "applied")

        await self.with_session(second, allowed_scope="work", allowed_project="work-app")

        async def third(session):
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}))
            self.assertEqual(current["items"], [])
        await self.with_session(third, allowed_scope="work", allowed_project="work-app")
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.db_hash)

    async def test_pilot_feedback_updates_only_explicit_vault_and_removes_old_text(self):
        pilot = self.data / "knowledge-pilot"
        pilot.mkdir()
        state = {"version": 1, "items": [{
            "id": "pilot-example", "recordId": "controlled", "nativeSessionId": "admin-source", "scope": "work",
            "scopeReason": "合成数据，已核验范围", "project": "work-app", "date": "2026-10-23",
            "sourcePath": str(self.root / "controlled-source.jsonl"), "userSummary": "合成诉求",
            "assistantSummary": "试点旧正文", "taskState": "in_progress", "verification": "source_recorded",
            "revision": 1, "disposition": "recorded", "updatedAt": "2026-10-23T00:00:00Z",
        }], "runs": [], "queries": [], "viewStatus": "pending"}
        (pilot / "state.json").write_text(json.dumps(state), encoding="utf-8")
        async def check(session):
            old = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "试点"}))["items"][0]
            applied = decoded(await session.call_tool("knowledge_feedback", {
                "scope": "work", "utterance": "这条改成：试点新正文",
                "targetId": old["id"], "expectedRevision": old["revision"],
            }))
            self.assertEqual(applied["status"], "applied")
            current = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "试点新正文"}))
            self.assertEqual(current["items"][0]["text"], "试点新正文")
            previous_query = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "旧正文"}))
            self.assertNotIn("试点旧正文", json.dumps(previous_query, ensure_ascii=False))
        await self.with_session(check)
        view = self.vault / "_system" / "pilots" / "knowledge-20261023" / "work.md"
        self.assertIn("试点新正文", view.read_text())
        self.assertNotIn("试点旧正文", view.read_text())
        self.assertFalse((self.data / "views").exists())
        self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), self.db_hash)

    async def test_source_failure_and_bad_registry_have_real_error_receipts(self):
        connection = sqlite3.connect(self.db)
        connection.execute("DROP TABLE embedding_metadata")
        connection.commit()
        connection.close()
        bad_schema_hash = hashlib.sha256(self.db.read_bytes()).hexdigest()
        async def check(session):
            broken = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}))
            self.assertEqual(broken["status"], "degraded")
            denied = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "query": "队列", "utterance": "忘记这条记录"}))
            self.assertEqual(denied["status"], "source_unavailable")
            self.assertEqual(hashlib.sha256(self.db.read_bytes()).hexdigest(), bad_schema_hash)
            self.db.unlink()
            context = decoded(await session.call_tool("knowledge_context", {"scope": "work", "query": "队列"}))
            self.assertEqual(context["status"], "degraded")
            feedback = decoded(await session.call_tool("knowledge_feedback", {"scope": "work", "query": "队列", "utterance": "忘记这条记录"}))
            self.assertEqual(feedback["status"], "source_unavailable")
            self.assertFalse(self.db.exists())
            self.assertFalse((self.data / "knowledge-context" / "overrides.json").exists())
            (self.data / "knowledge-runtime" / "registry.json").write_text("{ADMIN_SECRET", encoding="utf-8")
            health = await session.call_tool("knowledge_health", {})
            self.assertTrue(health.isError)
            self.assertNotIn("ADMIN_SECRET", str(health))
        await self.with_session(check)

if __name__ == "__main__":
    unittest.main()
