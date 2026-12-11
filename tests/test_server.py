"""Backend regressions. No lifespan, subprocess, live RPC, or real session access."""
import asyncio
import ast
import base64
import importlib.util
import io
import json
import sqlite3
import tempfile
import time
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import httpx
from PIL import Image
from starlette.requests import Request


ROOT = Path(__file__).resolve().parents[1]
# Execute the module with fake auth state; importing must never read/write pairing data.
SOURCE = ast.parse((ROOT / "server.py").read_text(encoding="utf-8"))
for statement in SOURCE.body:
    if isinstance(statement, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "AUTH_STATE" for t in statement.targets):
        statement.value = ast.parse('{"pin":"test-pin","secret":"test-secret"}', mode="eval").body
ast.fix_missing_locations(SOURCE)
spec = importlib.util.spec_from_loader("isolated_backend", loader=None)
server = importlib.util.module_from_spec(spec)
server.__file__ = str(ROOT / "server.py")
exec(compile(SOURCE, str(ROOT / "server.py"), "exec"), server.__dict__)


def request(path="/api/settings", body=None):
    raw = json.dumps(body or {}).encode()

    async def receive():
        return {"type": "http.request", "body": raw}

    return Request({"type": "http", "method": "POST", "path": path,
                    "query_string": b"", "headers": [], "client": ("127.0.0.1", 1)}, receive)


class FakeWorkerPool:
    """Route tests reuse an in-memory bridge; any real process start is forbidden."""
    def __init__(self, bridge):
        self.bridge = bridge
        self._active_turns = {}
    def get(self, thread_id):
        return None
    @asynccontextmanager
    async def session(self, thread_id=None, mark_persisted=False):
        yield SimpleNamespace(worker=self.bridge, rebind=Mock(), mark_persisted=Mock(),
                              mark_turn_started=Mock(), compact_seq=lambda: 0, mark_compacting=Mock())
    async def release_thread(self, thread_id):
        return False


class StubWorker:
    def __init__(self, worker_id=1):
        self.worker_id = worker_id
        self.initialized = True
        self.proc = SimpleNamespace(returncode=None)
        self._cleanup_proc = AsyncMock()


class BackendTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        server._FAST_CACHE.clear()
        server._REFRESH_TASKS.clear()
        server._SYNC_REVISIONS.clear()
        self.patches = [patch.object(server, "APP_DIR", self.root),
                        patch.object(server, "CODEX_HOME", self.root),
                        patch.object(server, "CONFIG_STATE_FILE", self.root / "state.json"),
                        patch.object(server, "AUTH_STATE", {"pin": "test-pin", "secret": "test-secret"}),
                        patch.object(server, "_send_via_desktop", AsyncMock(return_value=None)),
                        patch.object(server, "bridge", server.CodexAppServerBridge()),
                        patch.object(server.CodexAppServerBridge, "start", AsyncMock(side_effect=AssertionError("Live Codex start forbidden in tests")))]
        for item in self.patches:
            item.start()
        pool_patch = patch.object(server, "worker_pool", FakeWorkerPool(server.bridge))
        pool_patch.start()
        self.patches.append(pool_patch)
        server.watcher = server.RolloutWatcher(server.bridge)
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app,
                                        client=("127.0.0.1", 1)), base_url="http://backend.test")

    async def asyncTearDown(self):
        await self.client.aclose()
        tasks = list(server._REFRESH_TASKS.values()) + list(server.bridge._ws_tasks.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for item in reversed(self.patches):
            item.stop()
        self.temp.cleanup()

    async def test_upload_preview_and_send_actual_image(self):
        for fmt, filename, suffix in [("PNG", "photo.HEIC", ".png"),
                                       ("JPEG", "photo", ".jpg"),
                                       ("TIFF", "phone.tiff", ".png")]:
            with self.subTest(fmt=fmt):
                image = io.BytesIO()
                Image.new("RGB", (3, 2), "red").save(image, format=fmt)
                response = await self.client.post("/api/upload", json={"filename": filename,
                    "dataBase64": "data:image/unknown;base64," + base64.b64encode(image.getvalue()).decode()})
                self.assertEqual(response.status_code, 200)
                uploaded = response.json()
                self.assertEqual(Path(uploaded["path"]).suffix, suffix)
                preview = await self.client.get(uploaded["localImageUrl"])
                self.assertEqual(preview.status_code, 200)
                self.assertTrue(preview.headers["content-type"].startswith("image/"))
                with Image.open(io.BytesIO(preview.content)) as result:
                    self.assertEqual(result.size, (3, 2))
                rpc = AsyncMock(return_value={"turn": {"id": "turn"}})
                with patch.object(server, "_ensure_writable_thread", AsyncMock(return_value=("thread", None))), \
                     patch.object(server.bridge, "request", rpc):
                    sent = await self.client.post("/api/threads/thread/send", json={
                        "attachments": [{"type": "localImage", "path": uploaded["path"]}]})
                self.assertEqual(sent.status_code, 200)
                self.assertEqual(rpc.call_args.args[1]["input"],
                                 [{"type": "localImage", "path": uploaded["path"]}])

    async def test_turn_start_sets_the_selected_approval_and_sandbox_policy(self):
        rpc = AsyncMock(return_value={"turn": {"id": "turn"}})
        with patch.object(server, "_ensure_writable_thread", AsyncMock(return_value=("thread", None))), \
             patch.object(server.bridge, "request", rpc):
            for approval, expected in [
                ("never", {"type": "dangerFullAccess"}),
                ("on-request", {"type": "workspaceWrite", "networkAccess": False}),
                ("untrusted", {"type": "workspaceWrite", "networkAccess": False}),
            ]:
                response = await self.client.post("/api/threads/thread/send", json={"text": "hello", "approvalPolicy": approval})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(rpc.call_args.args[0], "turn/start")
                self.assertEqual(rpc.call_args.args[1]["approvalPolicy"], approval)
                self.assertEqual(rpc.call_args.args[1]["sandboxPolicy"], expected)

    async def test_invalid_uploads_are_client_errors_and_write_nothing(self):
        for payload, code in [([], 400), ({"dataBase64": "!bad!"}, 400),
                               ({"dataBase64": ""}, 400), ({"dataBase64": 7}, 400),
                               ({"filename": "phone.heic", "dataBase64": "bm90IGFuIGltYWdl"}, 415)]:
            with self.subTest(payload=payload):
                response = await self.client.post("/api/upload", json=payload)
                self.assertEqual(response.status_code, code)
        self.assertFalse((self.root / "uploads").exists())

    async def test_native_heic_upload_converts_to_previewable_png(self):
        try:
            import pillow_heif
        except ImportError:
            self.skipTest("pillow-heif is not installed")
        encoded = io.BytesIO()
        pillow_heif.from_pillow(Image.new("RGB", (4, 4), "blue")).save(encoded)
        response = await self.client.post("/api/upload", json={"filename": "phone.HEIC",
            "dataBase64": "data:image/heic;base64," + base64.b64encode(encoded.getvalue()).decode()})
        self.assertEqual(response.status_code, 200)
        uploaded = response.json()
        self.assertTrue(uploaded["path"].endswith(".png"))
        preview = await self.client.get(uploaded["localImageUrl"])
        self.assertEqual(preview.status_code, 200)
        with Image.open(io.BytesIO(preview.content)) as image:
            self.assertEqual(image.format, "PNG")
            self.assertEqual(image.size, (4, 4))

    async def test_remote_auth_is_still_required(self):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=server.app,
                client=("192.0.2.10", 1)), base_url="http://backend.test") as client:
            self.assertEqual((await client.post("/api/upload", json={})).status_code, 401)
            self.assertEqual((await client.get("/api/local-image?path=x.png")).status_code, 401)
            token = server.make_session_token("test-pin")
            self.assertEqual((await client.get("/api/local-image?path=x.png&token=" + token)).status_code, 404)

    async def test_pending_request_ids_preserve_jsonrpc_type_and_expose_ui_id(self):
        pending = server.CodexAppServerBridge._pending_request(42, "item/tool/requestUserInput", {
            "questions": [{"id": "q1"}], "threadId": "thread",
        })
        self.assertEqual(pending["id"], 42)
        self.assertEqual(pending["requestId"], "42")
        self.assertEqual(pending["kind"], "user_input")
        self.assertEqual(server.CodexAppServerBridge._request_kind("item/permissions/requestApproval"), "permissions")

    async def test_approval_responder_validates_typed_payloads_and_preserves_pending_on_error(self):
        stream = SimpleNamespace(write=Mock(), drain=AsyncMock())
        server.bridge.proc = SimpleNamespace(stdin=stream)
        server.bridge.pending_approvals["42"] = server.CodexAppServerBridge._pending_request(42,
            "item/tool/requestUserInput", {"questions": [{"id": "q1"}], "threadId": "thread"})
        with patch.object(server.bridge, "broadcast", AsyncMock()):
            for payload in [{}, {"decision": "accept"}, {"answers": {}}, {"answers": {"q1": {"answers": [""]}}}]:
                response = await self.client.post("/api/approvals/42", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertIn("42", server.bridge.pending_approvals)
            response = await self.client.post("/api/approvals/42", json={"answers": {"q1": {"answers": ["yes"]}}})
        self.assertEqual(response.status_code, 200)
        wire = json.loads(stream.write.call_args.args[0].decode())
        self.assertEqual(wire["id"], 42)
        self.assertEqual(wire["result"], {"answers": {"q1": {"answers": ["yes"]}}})
        self.assertNotIn("42", server.bridge.pending_approvals)

    async def test_unsupported_approval_types_cannot_be_misreported_as_approved(self):
        stream = SimpleNamespace(write=Mock(), drain=AsyncMock())
        server.bridge.proc = SimpleNamespace(stdin=stream)
        server.bridge.pending_approvals["unknown"] = server.CodexAppServerBridge._pending_request(
            "unknown", "account/chatgptAuthTokens/refresh", {})
        response = await self.client.post("/api/approvals/unknown", json={"decision": "accept"})
        self.assertEqual(response.status_code, 409)
        stream.write.assert_not_called()
        self.assertIn("unknown", server.bridge.pending_approvals)

    async def test_approval_decision_is_enum_validated(self):
        stream = SimpleNamespace(write=Mock(), drain=AsyncMock())
        server.bridge.proc = SimpleNamespace(stdin=stream)
        server.bridge.pending_approvals["request"] = server.CodexAppServerBridge._pending_request(
            "request", "item/commandExecution/requestApproval", {"command": "git status"})
        with patch.object(server.bridge, "broadcast", AsyncMock()):
            for decision in ["grant-all", {"acceptWithExecpolicyAmendment": {}}]:
                response = await self.client.post("/api/approvals/request", json={"decision": decision})
                self.assertEqual(response.status_code, 400)
                self.assertIn("request", server.bridge.pending_approvals)
            response = await self.client.post("/api/approvals/request", json={"decision": "acceptForSession"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(json.loads(stream.write.call_args.args[0].decode())["result"], {"decision": "acceptForSession"})

    async def test_approval_namespaces_use_their_installed_response_shapes(self):
        stream = SimpleNamespace(write=Mock(), drain=AsyncMock())
        server.bridge.proc = SimpleNamespace(stdin=stream)
        with patch.object(server.bridge, "broadcast", AsyncMock()):
            server.bridge.pending_approvals["current"] = server.CodexAppServerBridge._pending_request(
                1, "item/commandExecution/requestApproval", {})
            response = await self.client.post("/api/approvals/current", json={
                "decision": {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": ["rule"]}}})
            self.assertEqual(response.status_code, 200)
            server.bridge.pending_approvals["legacy"] = server.CodexAppServerBridge._pending_request(
                2, "execCommandApproval", {})
            response = await self.client.post("/api/approvals/legacy", json={"decision": "approved"})
            self.assertEqual(response.status_code, 200)
            server.bridge.pending_approvals["wrong-shape"] = server.CodexAppServerBridge._pending_request(
                3, "item/commandExecution/requestApproval", {})
            response = await self.client.post("/api/approvals/wrong-shape", json={"decision": "approved"})
            self.assertEqual(response.status_code, 400)
        self.assertEqual(json.loads(stream.write.call_args_list[0].args[0].decode())["result"], {
            "decision": {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": ["rule"]}}})
        self.assertEqual(json.loads(stream.write.call_args_list[1].args[0].decode())["result"], {"decision": "approved"})

    async def test_permission_response_accepts_protocol_optional_fields_and_default_scope(self):
        stream = SimpleNamespace(write=Mock(), drain=AsyncMock())
        server.bridge.proc = SimpleNamespace(stdin=stream)
        requested = {"network": {"enabled": True}, "fileSystem": {"entries": []}}
        server.bridge.pending_approvals["permissions"] = server.CodexAppServerBridge._pending_request(
            "permissions", "item/permissions/requestApproval", {"permissions": requested})
        with patch.object(server.bridge, "broadcast", AsyncMock()):
            response = await self.client.post("/api/approvals/permissions", json={
                "permissions": requested, "strictAutoReview": False})
        self.assertEqual(response.status_code, 200)
        wire = json.loads(stream.write.call_args.args[0].decode())
        self.assertEqual(wire["result"], {"permissions": requested, "strictAutoReview": False})

    async def test_desktop_context_reads_thread_usage_from_app_server(self):
        thread_usage = {"threadId": "thread", "groups": [{"totalTokens": 1234}]}
        calls = []

        async def rpc(method, params=None, timeout=30.0):
            calls.append((method, params))
            if method == "thread/read":
                return {"thread": {"id": "thread", "turns": [], "status": {"type": "idle"}}}
            if method == "account/usage/read":
                return {"threadUsage": thread_usage}
            raise AssertionError(method)

        with patch.object(server.bridge, "request", AsyncMock(side_effect=rpc)):
            response = await self.client.get("/api/threads/thread/desktop-context")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["usage"]["source"], "account/usage/read")
        self.assertEqual(response.json()["usage"]["totalTokens"], 1234)
        self.assertEqual([method for method, _ in calls], ["thread/read", "account/usage/read"])

    async def test_worker_pool_holds_thread_lock_until_session_exit(self):
        pool = server.ThreadWorkerPool(server.bridge)
        worker = StubWorker()
        pool.POST_TURN_RELEASE_DELAY = 3600.0
        with patch.object(pool, "_pop_or_start_worker", AsyncMock(return_value=worker)):
            entered = asyncio.Event()
            release = asyncio.Event()
            second_entered = asyncio.Event()

            async def first():
                async with pool.session("thread", mark_persisted=True):
                    entered.set()
                    await release.wait()

            async def second():
                await entered.wait()
                async with pool.session("thread"):
                    second_entered.set()

            first_task = asyncio.create_task(first())
            second_task = asyncio.create_task(second())
            await asyncio.wait_for(entered.wait(), 1.0)
            await asyncio.sleep(0.02)
            self.assertFalse(second_entered.is_set())
            release.set()
            await asyncio.wait_for(asyncio.gather(first_task, second_task), 1.0)
            self.assertTrue(second_entered.is_set())
        for task in list(pool._release_tasks.values()):
            task.cancel()
        await asyncio.gather(*pool._release_tasks.values(), return_exceptions=True)

    async def test_worker_pool_cleans_failed_stub_start(self):
        pool = server.ThreadWorkerPool(server.bridge)
        with patch.object(server.CodexAppServerBridge, "start", AsyncMock(side_effect=RuntimeError("stub failure"))):
            with self.assertRaisesRegex(RuntimeError, "stub failure"):
                await pool._pop_or_start_worker()
        self.assertEqual(pool._worker_threads, {})
        self.assertEqual(pool._busy_ops, {})
        self.assertEqual(pool._worker_locks, {})

    async def test_worker_pool_release_all_cancels_delayed_cleanup_tasks(self):
        pool = server.ThreadWorkerPool(server.bridge)
        worker = StubWorker()
        pool._worker_threads[worker.worker_id] = set()
        pool._busy_ops[worker.worker_id] = 0
        pool._active_turns[worker.worker_id] = set()
        pool._finished_turns[worker.worker_id] = set()
        pool._compact_seq[worker.worker_id] = 0
        pool._worker_locks[worker.worker_id] = asyncio.Lock()
        delayed = asyncio.create_task(asyncio.sleep(60))
        pool._release_tasks[worker.worker_id] = delayed
        pool.workers["thread"] = worker
        await pool.release_all()
        self.assertTrue(delayed.cancelled())
        self.assertEqual(pool._release_tasks, {})

    async def test_rollout_partial_unicode_line_and_truncation(self):
        path = self.root / "rollout.jsonl"
        line = json.dumps({"type": "event_msg", "payload": {"type": "task_started", "note": "λ"}},
                          ensure_ascii=False).encode() + b"\n"
        path.write_bytes(line[:-3])
        info = {"path": str(path), "offset": 0}
        self.assertEqual(server.RolloutWatcher._read_records(info), [])
        self.assertEqual(info["offset"], 0)
        with path.open("ab") as output:
            output.write(line[-3:])
        records = server.RolloutWatcher._read_records(info)
        self.assertEqual(len(records), 1)
        await server.watcher._process_record("thread", records[0])
        self.assertIn("thread", server.watcher.active_threads)  # No WS clients connected.
        path.write_bytes(b'{"type":"event_msg","payload":{"type":"task_complete"}}\n')
        for record in server.RolloutWatcher._read_records(info):
            await server.watcher._process_record("thread", record)
        self.assertNotIn("thread", server.watcher.active_threads)

    async def test_rpc_reply_does_not_wait_for_slow_websocket(self):
        stream = asyncio.StreamReader()
        writer = SimpleNamespace(write=Mock(), drain=AsyncMock())
        server.bridge.proc = SimpleNamespace(stdout=stream, stdin=writer)
        gate = asyncio.Event()
        ws = Mock()
        ws.send_text = AsyncMock(side_effect=lambda txt: None)

        async def blocked(txt):
            await gate.wait()

        ws.send_text.side_effect = blocked
        ws.close = AsyncMock()
        server.bridge.add_client(ws)
        reader = asyncio.create_task(server.bridge._read_loop())
        rpc = asyncio.create_task(server.bridge._raw_request("test", timeout=0.5))
        await asyncio.sleep(0)
        stream.feed_data(b'{"method":"event","params":{}}\n{"id":1,"result":{"ok":true}}\n')
        self.assertEqual(await asyncio.wait_for(rpc, 0.2), {"ok": True})
        self.assertFalse(gate.is_set())
        server.bridge.remove_client(ws)
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)

    async def test_slow_socket_overflow_closes_1013(self):
        ws = Mock(send_text=AsyncMock(), close=AsyncMock())
        server.bridge.add_client(ws)
        await server.bridge.broadcast({"delta": "x" * (8 * 1024 * 1024)})
        await asyncio.sleep(0.02)
        self.assertNotIn(ws, server.bridge.ws_clients)
        ws.close.assert_awaited_with(code=1013)

    async def test_request_timeout_includes_drain_and_cleans_pending(self):
        async def blocked():
            await asyncio.Event().wait()

        server.bridge.proc = SimpleNamespace(stdin=SimpleNamespace(write=Mock(), drain=blocked))
        with self.assertRaises(TimeoutError):
            await server.bridge._raw_request("test", timeout=0.01)
        self.assertEqual(server.bridge.pending, {})
        task = asyncio.create_task(server.bridge._raw_request("test"))
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        self.assertEqual(server.bridge.pending, {})

    async def test_rpc_eof_fails_pending_without_timeout(self):
        stream = asyncio.StreamReader()
        server.bridge.proc = SimpleNamespace(stdout=stream)
        future = asyncio.get_running_loop().create_future()
        server.bridge.pending[1] = future
        stream.feed_eof()
        await server.bridge._read_loop()
        with self.assertRaisesRegex(RuntimeError, "disconnected"):
            await future
        self.assertEqual(server.bridge.pending, {})

    async def test_overlapping_refreshes_share_work_after_client_cancellation(self):
        gate = asyncio.Event()
        calls = 0

        async def work():
            nonlocal calls
            calls += 1
            await gate.wait()
            return "result"

        first = asyncio.create_task(server._singleflight("test", work))
        second = asyncio.create_task(server._singleflight("test", work))
        await asyncio.sleep(0)
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        gate.set()
        self.assertEqual(await second, "result")
        self.assertEqual(calls, 1)

    async def test_thread_cache_does_not_label_old_reply_with_new_revision(self):
        path = self.root / "rollout.jsonl"
        path.write_bytes(b"old\n")
        server.watcher.watch("thread", str(path))

        async def rpc(*args, **kwargs):
            path.write_bytes(b"new revision\n")
            return {"thread": {"id": "thread", "path": str(path), "turns": []}}

        with patch.object(server.bridge, "request", AsyncMock(side_effect=rpc)):
            await server.api_thread_read("thread", request())
        self.assertNotIn("thread:thread", server._FAST_CACHE)

    async def test_thread_cache_expiry_and_status_are_independent_of_file_writes(self):
        path = self.root / "rollout.jsonl"
        path.write_bytes(b"same\n")
        server.watcher.watch("thread", str(path))
        server._FAST_CACHE["thread:thread"] = {"sig": server._stat_sig(path), "ts": time.monotonic() - 3,
                                                "val": {"thread": {"id": "old"}}}
        rpc = AsyncMock(return_value={"thread": {"id": "thread", "path": str(path)}})
        with patch.object(server.bridge, "request", rpc):
            await server.api_thread_read("thread", request())
        rpc.assert_awaited_once()
        server._FAST_CACHE["threads_base"] = {"sig": server._threads_db_sig(), "ts": time.monotonic(),
            "val": {"threads": [{"id": "thread", "status": {"type": "idle"}}],
                    "projects": [], "pinnedIds": [], "workspaces": []}}
        server.watcher.active_threads["thread"] = "working"
        result = await server.api_threads(request())
        self.assertEqual(result["threads"][0]["status"]["type"], "active")

    async def test_empty_mcp_list_does_not_force_settings_refresh(self):
        server._FAST_CACHE["settings"] = {"val": {"mcps": []}, "ts": time.monotonic() - 3}
        with patch.object(server, "_refresh_settings_cache", AsyncMock()) as refresh:
            self.assertEqual(await server.api_settings_get(request()), {"mcps": []})
        refresh.assert_not_called()

    async def test_steer_timeout_does_not_start_duplicate_turn(self):
        rpc = AsyncMock(side_effect=TimeoutError)
        with patch.object(server, "_ensure_writable_thread", AsyncMock(return_value=("thread", None))), \
             patch.object(server.bridge, "request", rpc):
            response = await self.client.post("/api/threads/thread/send", json={"text": "hello", "activeTurnId": "turn"})
        self.assertEqual(response.status_code, 504)
        self.assertEqual([c.args[0] for c in rpc.call_args_list], ["turn/steer"])

    async def test_malformed_attachment_is_rejected_before_loading_thread(self):
        with patch.object(server, "_ensure_writable_thread", AsyncMock()) as ensure:
            for attachments in [[None], [{"type": "localImage"}], [{"type": "unknown"}], "bad"]:
                response = await self.client.post("/api/threads/thread/send", json={"attachments": attachments})
                self.assertEqual(response.status_code, 400)
        ensure.assert_not_called()

    async def test_mutation_routes_broadcast_without_nameerror(self):
        conn = sqlite3.connect(self.root / "state_5.sqlite")
        conn.executescript("""CREATE TABLE projects(id TEXT, name TEXT, metadata TEXT, position INT,
                            created_at_ms INT, updated_at_ms INT);
                            CREATE TABLE project_roots(project_id TEXT, position INT, path TEXT);
                            CREATE TABLE threads(id TEXT, project_id TEXT);""")
        conn.close()
        sidebar = {"pinnedIds": [], "dbThreads": {}}
        with patch.object(server.bridge, "request", AsyncMock(return_value={})), \
             patch.object(server.bridge, "broadcast", AsyncMock()) as broadcast, \
             patch.object(server, "_read_codex_desktop_sidebar_state", return_value=sidebar):
            for endpoint, body in [("rename", {"name": "test"}), ("archive", {}), ("delete", {}), ("pin", {})]:
                self.assertEqual((await self.client.post("/api/threads/thread/" + endpoint, json=body)).status_code, 200)
            response = await self.client.post("/api/projects", json={"name": "test", "roots": [str(self.root)]})
            self.assertEqual(response.status_code, 200)
            pid = response.json()["id"]
            self.assertEqual((await self.client.post("/api/projects/" + pid, json={"name": "renamed"})).status_code, 200)
            self.assertEqual((await self.client.post("/api/projects/" + pid + "/delete")).status_code, 200)
        self.assertEqual(broadcast.await_count, 7)

    async def test_proxy_check_runs_off_event_loop(self):
        import threading
        main_thread = threading.get_ident()
        observed = []

        def health():
            observed.append(threading.get_ident())
            return {"online": False, "config": None}

        with patch.object(server, "check_proxy_health", health), patch.object(server, "get_lan_ip", return_value="127.0.0.1"):
            response = await self.client.get("/api/status")
        self.assertEqual(response.status_code, 200)
        self.assertTrue(observed and all(t != main_thread for t in observed))


if __name__ == "__main__":
    unittest.main()
