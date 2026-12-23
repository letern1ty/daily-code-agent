#!/usr/bin/env python3
"""仅暴露上下文、反馈和健康检查；以隔离JSON worker复用当前知识核心。"""
from __future__ import annotations
import argparse
import asyncio
import json
import logging
import os
from pathlib import Path
import shutil
import signal
import sys
from typing import Literal
from uuid import uuid4

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

REPO_ROOT = Path(__file__).resolve().parents[1]
MAX_INPUT_BYTES = 65_536

class WorkerFailure(Exception):
    def __init__(self, code: str, message: str, retryable: bool = False):
        super().__init__(message)
        self.code, self.message, self.retryable = code, message, retryable

    def payload(self):
        return {"ok": False, "error": {"code": self.code, "message": self.message, "retryable": self.retryable}}

def explicit_path(value: str, label: str) -> Path:
    if not value or not Path(value).is_absolute() or Path(value).resolve() == Path("/") or any(x in value for x in ("\0", "\r", "\n")):
        raise ValueError(label + "必须显式指定具体绝对路径")
    return Path(value).resolve()

class WorkerBridge:
    """每次调用独立进程与请求身份；没有由工具参数控制的执行命令。"""
    def __init__(self, data_dir: str, db_path: str, vault_path: str, *, node: str | None = None, timezone: str = "UTC",
                 timeout: float = 10, output_limit: int = 1_048_576, concurrency: int = 4,
                 command: tuple[str, ...] | None = None, allowed_scope: Literal["work", "personal"] | None = None,
                 allowed_project: str | None = None):
        if allowed_scope is not None and (not isinstance(allowed_scope, str) or allowed_scope not in ("work", "personal")):
            raise ValueError("固定知识访问范围必须为work或personal")
        self._allowed_scope = allowed_scope
        if allowed_project is not None and (allowed_scope is None or not isinstance(allowed_project, str) or
                not allowed_project or allowed_project != allowed_project.strip() or len(allowed_project) > 200 or
                any(char in allowed_project for char in ("\0", "\r", "\n"))):
            raise ValueError("固定项目必须与固定域一起配置，名称须为不含控制字符的1至200字字符串")
        self._allowed_project = allowed_project
        self.data_dir = explicit_path(data_dir, "dataDir")
        self.db_path = explicit_path(db_path, "dbPath")
        self.vault_path = explicit_path(vault_path, "vaultPath")
        if not 0 < timeout <= 60 or not 1024 <= output_limit <= 8_388_608 or not 1 <= concurrency <= 8:
            raise ValueError("worker资源限制无效")
        executable = node or shutil.which("node")
        if command is None:
            if not executable or not Path(executable).is_absolute() or not Path(executable).is_file():
                raise ValueError("需要可定位的Node可执行文件")
            loader = REPO_ROOT / "node_modules" / "tsx" / "dist" / "loader.mjs"
            worker = REPO_ROOT / "src" / "knowledgeMcpWorker.ts"
            if not loader.is_file() or not worker.is_file():
                raise ValueError("本项目现有tsx或worker不可用")
            self.command = (executable, "--import", str(loader), str(worker), "--data-dir", str(self.data_dir),
                            "--db-path", str(self.db_path), "--vault-path", str(self.vault_path), "--timezone", timezone)
        else:
            # 仅构造时的测试依赖注入；CLI及MCP工具不接收此字段。
            self.command = tuple(command)
        self.timeout, self.output_limit = timeout, output_limit
        self.gate = asyncio.Semaphore(concurrency)

    async def invoke(self, operation: str, arguments: dict):
        # 范围只来自可信启动配置；模型参数不能扩大权限，且在创建Node进程前拒绝。
        if self._allowed_scope is not None and operation in ("context", "feedback") and arguments.get("scope") != self._allowed_scope:
            raise WorkerFailure("SCOPE_NOT_ALLOWED", "请求范围不属于此入口绑定的知识域")
        if self._allowed_project is not None and operation in ("context", "feedback"):
            if arguments.get("project") is not None and arguments["project"] != self._allowed_project:
                raise WorkerFailure("PROJECT_NOT_ALLOWED", "请求项目不属于此入口绑定的项目")
            # 缺省值由可信启动绑定补齐，不把省略project解释为扩大到同域全部项目。
            arguments = {**arguments, "project": self._allowed_project}
        request_id = uuid4().hex
        packet = json.dumps({"id": request_id, "operation": operation, "arguments": arguments}, ensure_ascii=False).encode()
        if len(packet) > MAX_INPUT_BYTES:
            raise WorkerFailure("INPUT_LIMIT", "请求超过大小上限")
        # 不继承NODE_OPTIONS、凭据、HOME或业务环境，固定数据路径由argv传递。
        env = {"PATH": os.environ.get("PATH", os.defpath), "LANG": "C.UTF-8", "TSX_DISABLE_CACHE": "1"}
        async with self.gate:
            process = None
            tasks = []
            try:
                process = await asyncio.create_subprocess_exec(
                    *self.command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE, cwd=str(REPO_ROOT), env=env,
                    start_new_session=(os.name == "posix"),
                )
                async def bounded(stream, limit):
                    chunks, length = [], 0
                    while True:
                        chunk = await stream.read(16_384)
                        if not chunk:
                            return b"".join(chunks)
                        length += len(chunk)
                        if length > limit:
                            raise WorkerFailure("OUTPUT_LIMIT", "worker输出超过大小上限")
                        chunks.append(chunk)

                async def write_input():
                    process.stdin.write(packet)
                    await process.stdin.drain()
                    process.stdin.close()
                tasks = [
                    asyncio.create_task(bounded(process.stdout, self.output_limit)),
                    asyncio.create_task(bounded(process.stderr, 65_536)),
                    asyncio.create_task(write_input()), asyncio.create_task(process.wait()),
                ]
                output, _stderr, _written, returncode = await asyncio.wait_for(
                    asyncio.gather(*tasks), timeout=self.timeout)
                try:
                    response = json.loads(output)
                except (ValueError, UnicodeDecodeError):
                    raise WorkerFailure("INVALID_WORKER_RESPONSE", "worker未返回单个有效JSON对象") from None
                if not isinstance(response, dict) or response.get("id") != request_id or not isinstance(response.get("ok"), bool):
                    raise WorkerFailure("INVALID_WORKER_RESPONSE", "worker返回身份或结构不匹配")
                if response["ok"] is False:
                    error = response.get("error")
                    if not isinstance(error, dict) or not isinstance(error.get("code"), str) or not isinstance(error.get("message"), str):
                        raise WorkerFailure("INVALID_WORKER_RESPONSE", "worker错误回执结构无效")
                    raise WorkerFailure(error["code"], error["message"], error.get("retryable") is True)
                if returncode != 0 or not isinstance(response.get("result"), dict):
                    raise WorkerFailure("WORKER_EXIT", "worker异常退出或结果结构无效", True)
                if operation == "health":
                    return {**response["result"], "accessScope": {
                        "mode": "fixed" if self._allowed_scope is not None else "unbound",
                        "scope": self._allowed_scope,
                        **({"project": self._allowed_project} if self._allowed_project is not None else {}),
                    }}
                return response["result"]
            except asyncio.TimeoutError:
                raise WorkerFailure("WORKER_TIMEOUT", "worker执行超时，反馈结果可能未知；重试前请重新读取", True) from None
            except WorkerFailure:
                raise
            except asyncio.CancelledError:
                raise
            except Exception:
                raise WorkerFailure("WORKER_EXIT", "worker无法启动或意外中断；没有确认操作完成", True) from None
            finally:
                if process is not None:
                    # 结束整个请求进程组，避免超时后SQLite等后代进程遗留。
                    if os.name == "posix":
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    elif process.returncode is None:
                        process.kill()
                    for task in tasks:
                        if not task.done():
                            task.cancel()
                    if tasks:
                        await asyncio.gather(*tasks, return_exceptions=True)
                    # 超限读取取消后仍需排空管道，避免子进程退出等待被缓冲区背压卡住。
                    async def discard(stream):
                        while await stream.read(16_384):
                            pass
                    await asyncio.wait_for(asyncio.gather(
                        discard(process.stdout), discard(process.stderr), process.wait()), timeout=2)

def create_server(bridge: WorkerBridge) -> FastMCP:
    server = FastMCP("knowledge-runtime", log_level="ERROR")

    async def call(operation, arguments):
        try:
            return await bridge.invoke(operation, arguments)
        except WorkerFailure as error:
            raise ToolError(json.dumps(error.payload(), ensure_ascii=False)) from None

    @server.tool()
    async def knowledge_context(scope: Literal["work", "personal"], query: str, project: str | None = None, limit: int = 5) -> dict:
        """读取已登记域内的当前知识；目前为词项检索，不是向量语义检索。"""
        args = {"scope": scope, "query": query, "limit": limit}
        if project is not None:
            args["project"] = project
        return await call("context", args)

    @server.tool()
    async def knowledge_feedback(scope: Literal["work", "personal"], utterance: str, query: str | None = None,
                                 project: str | None = None, targetId: str | None = None, expectedRevision: str | None = None) -> dict:
        """按当前用户明确原话更正或撤出；范围、目标、版本与来源门禁由统一核心处理。"""
        args = {"scope": scope, "utterance": utterance}
        for key, value in (("query", query), ("project", project), ("targetId", targetId), ("expectedRevision", expectedRevision)):
            if value is not None:
                args[key] = value
        return await call("feedback", args)

    @server.tool()
    async def knowledge_health() -> dict:
        """实际读取独立注册表；只返回健康与统计，不暴露管理员来源登记内容。"""
        return await call("health", {})

    return server

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--db-path", required=True)
    parser.add_argument("--vault-path", required=True)
    parser.add_argument("--node")
    parser.add_argument("--timezone", default="UTC")
    parser.add_argument("--allowed-scope", choices=("work", "personal"), default=None,
                        help="可信启动配置固定访问域；未指定时保留兼容行为")
    parser.add_argument("--allowed-project", default=None,
                        help="可信启动配置固定项目，须同时指定--allowed-scope；省略请求project时自动使用此项目")
    parser.add_argument("--worker-timeout", type=float, default=10)
    parser.add_argument("--max-output-bytes", type=int, default=1_048_576)
    parser.add_argument("--max-concurrency", type=int, default=4)
    args = parser.parse_args()
    try:
        bridge = WorkerBridge(args.data_dir, args.db_path, args.vault_path, node=args.node, timezone=args.timezone,
                              timeout=args.worker_timeout, output_limit=args.max_output_bytes, concurrency=args.max_concurrency,
                              allowed_scope=args.allowed_scope, allowed_project=args.allowed_project)
    except ValueError as error:
        parser.error(str(error))
    logging.basicConfig(stream=sys.stderr, level=logging.ERROR)
    create_server(bridge).run(transport="stdio")

if __name__ == "__main__":
    main()
