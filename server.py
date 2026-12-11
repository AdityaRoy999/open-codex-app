import asyncio
import base64
import binascii
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
import copy
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set

import uvicorn
import qrcode
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response
from starlette.middleware.gzip import GZipMiddleware
from sync_store import DeliveryStore, DeliveryConflict, attach_deliveries, merge_turns

APP_DIR = Path(__file__).resolve().parent
CONFIG_STATE_FILE = APP_DIR / ".remote_state.json"
CODEX_HOME = Path.home() / ".codex"
PROXY_SCRIPT = CODEX_HOME / "codex_strip_proxy.py"
DEFAULT_PORT = int(os.environ.get("CODEX_REMOTE_PORT", "8787"))
PROXY_PORT = 8899


_LAN_IP_CACHE: Dict[str, Any] = {"val": "127.0.0.1", "ts": 0.0}
_PROXY_CACHE: Dict[str, Any] = {"val": {"online": False, "config": None}, "ts": 0.0}
_FAST_CACHE: Dict[str, Any] = {}
_REFRESH_TASKS: Dict[str, asyncio.Task] = {}
_SYNC_REVISIONS: Dict[str, int] = {}
_SYNC_EPOCH = uuid.uuid4().hex


def delivery_store():
    return DeliveryStore(APP_DIR / ".remote_sync.sqlite")


async def delivery_disk(func, *args):
    # Cancellation must not leave SQLite running after the owning request shuts down.
    task = asyncio.create_task(asyncio.to_thread(func, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise


def invalidate_thread(thread_id: str):
    _SYNC_REVISIONS[thread_id] = _SYNC_REVISIONS.get(thread_id, 0) + 1
    _FAST_CACHE.pop(f"thread:{thread_id}", None)
    for key in list(_FAST_CACHE):
        if key.startswith('threads_base'):
            _FAST_CACHE.pop(key, None)
    return _SYNC_REVISIONS[thread_id]


async def _singleflight(key: str, work):
    """Share overlapping reads/refreshes, even if one HTTP client disconnects."""
    task = _REFRESH_TASKS.get(key)
    if task is None or task.done():
        task = asyncio.create_task(work())
        _REFRESH_TASKS[key] = task

        def done(completed):
            if _REFRESH_TASKS.get(key) is completed:
                _REFRESH_TASKS.pop(key, None)
            if not completed.cancelled():
                completed.exception()  # Also consume failures of background refreshes.

        task.add_done_callback(done)
    return await asyncio.shield(task)


def _stat_sig(p: Path) -> tuple[int, int]:
    try:
        st = p.stat()
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return (0, 0)


def _threads_db_sig() -> tuple:
    return (
        _stat_sig(CODEX_HOME / "state_5.sqlite"),
        _stat_sig(CODEX_HOME / "state_5.sqlite-wal"),
        _stat_sig(CODEX_HOME / ".codex-global-state.json"),
        _stat_sig(CONFIG_STATE_FILE),
    )


def get_lan_ip() -> str:
    now = time.monotonic()
    if now - _LAN_IP_CACHE["ts"] < 10.0:
        return _LAN_IP_CACHE["val"]
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        _LAN_IP_CACHE["val"] = ip
        _LAN_IP_CACHE["ts"] = now
        return ip
    except Exception:
        return _LAN_IP_CACHE["val"]


def find_codex_exe() -> str:
    env_path = os.environ.get("CODEX_EXE_PATH")
    if env_path and os.path.exists(env_path):
        return env_path
    try:
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-Command", "(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation"],
            text=True,
            timeout=8,
        ).strip()
        if out:
            candidate = os.path.join(out, "app", "resources", "codex.exe")
            if os.path.exists(candidate):
                return candidate
    except Exception:
        pass
    # Fallback to PATH
    return "codex"


def find_cloudflared() -> Optional[str]:
    candidates = [
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
        r"C:\Program Files\cloudflared\cloudflared.exe",
    ]
    for c in candidates:
        if os.path.exists(c):
            return c
    return None


def load_or_init_auth_state() -> Dict[str, str]:
    if CONFIG_STATE_FILE.exists():
        try:
            data = json.loads(CONFIG_STATE_FILE.read_text(encoding="utf-8"))
            if data.get("pin") and data.get("secret"):
                return data
        except Exception:
            pass
    state = {
        "pin": f"{secrets.randbelow(900000) + 100000}",
        "secret": secrets.token_hex(24),
    }
    CONFIG_STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    return state


AUTH_STATE = load_or_init_auth_state()


def make_session_token(pin: str) -> str:
    return hmac.new(AUTH_STATE["secret"].encode("utf-8"), pin.encode("utf-8"), hashlib.sha256).hexdigest()


def is_authorized(token: Optional[str]) -> bool:
    if not token:
        return False
    expected = make_session_token(AUTH_STATE["pin"])
    return hmac.compare_digest(token.strip(), expected)


def is_localhost_request(client_host: Optional[str]) -> bool:
    return client_host in ("127.0.0.1", "::1", "localhost")


def check_proxy_health(force: bool = False) -> Dict[str, Any]:
    now = time.monotonic()
    if not force and (now - _PROXY_CACHE["ts"] < 2.5):
        return _PROXY_CACHE["val"]
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PROXY_PORT}/dashboard/api/config", timeout=1.0) as r:
            res = {"online": True, "config": json.loads(r.read().decode("utf-8"))}
    except Exception:
        res = {"online": False, "config": None}
    _PROXY_CACHE["val"] = res
    _PROXY_CACHE["ts"] = now
    return res


def ensure_proxy_running():
    if check_proxy_health()["online"]:
        return
    if PROXY_SCRIPT.exists():
        try:
            creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            subprocess.Popen(
                [sys.executable, "-u", str(PROXY_SCRIPT)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=creation_flags,
            )
        except Exception:
            pass


def _valid_requested_permissions(value: Any) -> bool:
    """Recognize the installed protocol's permission profile without inventing grants."""
    if not isinstance(value, dict) or set(value) - {"network", "fileSystem"}:
        return False
    network = value.get("network")
    if network is not None and (not isinstance(network, dict) or
                                (network.get("enabled") is not None and type(network["enabled"]) is not bool)):
        return False
    fs = value.get("fileSystem")
    if fs is None:
        return True
    if not isinstance(fs, dict):
        return False
    depth = fs.get("globScanMaxDepth")
    if depth is not None and (type(depth) is not int or depth < 1):
        return False
    for key in ("read", "write"):
        paths = fs.get(key)
        if paths is not None and (not isinstance(paths, list) or any(not isinstance(p, str) or not p for p in paths)):
            return False
    entries = fs.get("entries")
    if entries is not None:
        if not isinstance(entries, list):
            return False
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("access") not in ("read", "write", "deny"):
                return False
            path = entry.get("path")
            if not isinstance(path, dict):
                return False
            kind = path.get("type")
            if kind in ("path", "glob_pattern"):
                field = "path" if kind == "path" else "pattern"
                if not isinstance(path.get(field), str) or not path[field]:
                    return False
            elif kind == "special":
                special = path.get("value")
                if not isinstance(special, dict):
                    return False
                name = special.get("kind")
                if name not in ("root", "minimal", "project_roots", "tmpdir", "slash_tmp", "unknown"):
                    return False
                if name == "unknown" and not isinstance(special.get("path"), str):
                    return False
                if special.get("subpath") is not None and not isinstance(special["subpath"], str):
                    return False
            else:
                return False
    return True


def _validate_permission_response(requested: Any, response: Dict[str, Any]):
    # This UI supports deny-all or exactly the requested profile. Partial grants,
    # path normalization, policy amendments, and unrequested privileges are excluded.
    if set(response) - {"permissions", "scope", "strictAutoReview"}:
        raise HTTPException(status_code=400, detail="Unsupported permission response fields")
    scope = response.get("scope", "turn")
    if scope not in ("turn", "session"):
        raise HTTPException(status_code=400, detail="Permission scope must be turn or session")
    strict_auto_review = response.get("strictAutoReview")
    if strict_auto_review is not None and type(strict_auto_review) is not bool:
        raise HTTPException(status_code=400, detail="strictAutoReview must be boolean or null")
    granted = response.get("permissions")
    if not isinstance(granted, dict):
        raise HTTPException(status_code=400, detail="permissions must be an object")
    if not granted:
        if scope != "turn":
            raise HTTPException(status_code=400, detail="Decline with empty permissions and turn scope")
        return
    if (not _valid_requested_permissions(requested) or
            json.dumps(granted, sort_keys=True) != json.dumps(requested, sort_keys=True)):
        raise HTTPException(status_code=400, detail="Grant only exactly the permissions requested by Codex")


def _validate_approval_response(method: str, response: Dict[str, Any]):
    if set(response) != {"decision"}:
        raise HTTPException(status_code=400, detail="Approval responses require a decision")
    decision = response.get("decision")

    if method == "item/fileChange/requestApproval":
        valid = {"accept", "acceptForSession", "decline", "cancel"}
        if decision not in valid:
            raise HTTPException(status_code=400, detail="Unsupported file-change approval decision")
        return

    if method == "item/commandExecution/requestApproval":
        if isinstance(decision, str) and decision in {"accept", "acceptForSession", "decline", "cancel"}:
            return
        if isinstance(decision, dict) and set(decision) == {"acceptWithExecpolicyAmendment"}:
            amendment = decision["acceptWithExecpolicyAmendment"]
            if (isinstance(amendment, dict) and set(amendment) == {"execpolicy_amendment"} and
                    isinstance(amendment["execpolicy_amendment"], list) and
                    all(isinstance(item, str) for item in amendment["execpolicy_amendment"])):
                return
        if isinstance(decision, dict) and set(decision) == {"applyNetworkPolicyAmendment"}:
            amendment = decision["applyNetworkPolicyAmendment"]
            policy = amendment.get("network_policy_amendment") if isinstance(amendment, dict) else None
            if (isinstance(amendment, dict) and set(amendment) == {"network_policy_amendment"} and
                    isinstance(policy, dict) and set(policy) == {"action", "host"} and
                    policy["action"] in {"allow", "deny"} and isinstance(policy["host"], str)):
                return
        raise HTTPException(status_code=400, detail="Unsupported command approval decision")

    if method in {"execCommandApproval", "applyPatchApproval"}:
        if isinstance(decision, str) and decision in {"approved", "approved_for_session", "timed_out", "abort"}:
            return
        if isinstance(decision, dict) and set(decision) == {"approved_execpolicy_amendment"}:
            amendment = decision["approved_execpolicy_amendment"]
            if (isinstance(amendment, dict) and set(amendment) == {"proposed_execpolicy_amendment"} and
                    isinstance(amendment["proposed_execpolicy_amendment"], list) and
                    all(isinstance(item, str) for item in amendment["proposed_execpolicy_amendment"])):
                return
        if isinstance(decision, dict) and set(decision) == {"network_policy_amendment"}:
            amendment = decision["network_policy_amendment"]
            policy = amendment.get("network_policy_amendment") if isinstance(amendment, dict) else None
            if (isinstance(amendment, dict) and set(amendment) == {"network_policy_amendment"} and
                    isinstance(policy, dict) and set(policy) == {"action", "host"} and
                    policy["action"] in {"allow", "deny"} and isinstance(policy["host"], str)):
                return
        if isinstance(decision, dict) and set(decision) == {"denied"}:
            denied = decision["denied"]
            if (isinstance(denied, dict) and set(denied) == {"rejection"} and
                    isinstance(denied["rejection"], str)):
                return
        raise HTTPException(status_code=400, detail="Unsupported legacy approval decision")

    raise HTTPException(status_code=409, detail="This request type is not supported by the mobile controls")


class CodexAppServerBridge:
    """Manages a `codex app-server --stdio` subprocess and broadcasts events."""

    def __init__(self, primary: Optional["CodexAppServerBridge"] = None, worker_id: int = 0):
        self.primary: CodexAppServerBridge = primary if primary is not None else self
        self.worker_id: int = worker_id
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.next_id: int = 1
        self.pending: Dict[int, asyncio.Future] = {}
        if primary is None:
            self.pending_approvals: Dict[str, Dict[str, Any]] = {}
            self._approval_owners: Dict[str, CodexAppServerBridge] = {}
            self.token_usage: Dict[str, Dict[str, Any]] = {}
        else:
            self.pending_approvals = primary.pending_approvals
            self._approval_owners = primary._approval_owners
            self.token_usage = primary.token_usage
        self._responding_requests: Set[str] = set()
        self.ws_clients: Set[WebSocket] = set()
        self._ws_queues: Dict[WebSocket, asyncio.Queue] = {}
        self._ws_tasks: Dict[WebSocket, asyncio.Task] = {}
        self._ws_bytes: Dict[WebSocket, int] = {}
        self.reader_task: Optional[asyncio.Task] = None
        self.stderr_task: Optional[asyncio.Task] = None
        self.lock = asyncio.Lock()
        self.initialized = False
        self.codex_exe = "codex"
        self.server_info: Dict[str, Any] = {}
        self.on_notification: Optional[Callable[["CodexAppServerBridge", str, Dict[str, Any]], None]] = None
        self.on_approval_resolved: Optional[Callable[["CodexAppServerBridge", str], None]] = None
        self.on_disconnected: Optional[Callable[["CodexAppServerBridge"], None]] = None

    @staticmethod
    def _request_kind(method: str) -> str:
        if method == "item/tool/requestUserInput":
            return "user_input"
        if method == "item/permissions/requestApproval":
            return "permissions"
        if method in {
            "item/commandExecution/requestApproval",
            "item/fileChange/requestApproval",
            "execCommandApproval",
            "applyPatchApproval",
        }:
            return "approval"
        return "unsupported"

    @classmethod
    def _pending_request(
        cls,
        request_id: Any,
        method: str,
        params: Any,
        request_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        req_key = request_key if request_key is not None else str(request_id)
        return {
            "id": request_id,
            "requestId": req_key,
            "method": method,
            "kind": cls._request_kind(method),
            "params": params if isinstance(params, dict) else {},
            "createdAt": time.time(),
        }

    async def start(self):
        async with self.lock:
            if self.proc and self.proc.returncode is None and self.initialized:
                return
            await self._cleanup_proc()
            self.codex_exe = await asyncio.to_thread(find_codex_exe)
            self.proc = await asyncio.create_subprocess_exec(
                self.codex_exe,
                "app-server",
                "--stdio",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                limit=32 * 1024 * 1024,
            )
            self.reader_task = asyncio.create_task(self._read_loop())
            self.stderr_task = asyncio.create_task(self._stderr_loop())
            res = await self._raw_request(
                "initialize",
                {
                    "clientInfo": {"name": "codex-remote", "version": "1.0.0"},
                    "capabilities": {"experimentalApi": True},
                },
                timeout=20.0,
            )
            self.server_info = res or {}
            await self._raw_notify("initialized", {})
            self.initialized = True

    async def _cleanup_proc(self):
        self.initialized = False
        stale_keys = [k for k, owner in list(self._approval_owners.items()) if owner is self]
        for k in stale_keys:
            self._approval_owners.pop(k, None)
            self.pending_approvals.pop(k, None)
            await self.broadcast({"type": "approval_resolved", "requestId": k})
        cancelled = []
        current_task = asyncio.current_task()
        for t in (self.reader_task, self.stderr_task):
            if t and t is not current_task and not t.done():
                t.cancel()
                cancelled.append(t)
        if cancelled:
            await asyncio.gather(*cancelled, return_exceptions=True)
        if self.proc and self.proc.returncode is None:
            try:
                if self.proc.stdin:
                    self.proc.stdin.close()
            except Exception:
                pass
            try:
                await asyncio.wait_for(self.proc.wait(), timeout=0.15)
            except Exception:
                try:
                    self.proc.terminate()
                    await asyncio.wait_for(self.proc.wait(), timeout=2.0)
                except Exception:
                    try:
                        self.proc.kill()
                    except Exception:
                        pass
        self.proc = None
        for fut in self.pending.values():
            if not fut.done():
                fut.set_exception(RuntimeError("Codex app-server restarted"))
        self.pending.clear()

    async def _stderr_loop(self):
        assert self.proc and self.proc.stderr
        try:
            while True:
                line = await self.proc.stderr.readline()
                if not line:
                    break
        except asyncio.CancelledError:
            pass

    async def _read_loop(self):
        assert self.proc and self.proc.stdout
        try:
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    break
                text = raw.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    msg = json.loads(text)
                except Exception:
                    continue

                if "id" in msg and ("result" in msg or "error" in msg) and "method" not in msg:
                    req_id = msg["id"]
                    fut = self.pending.pop(req_id, None)
                    if fut and not fut.done():
                        if "error" in msg and msg["error"] is not None:
                            fut.set_exception(RuntimeError(msg["error"].get("message") or json.dumps(msg["error"])))
                        else:
                            fut.set_result(msg.get("result"))
                elif "id" in msg and "method" in msg:
                    # Server-initiated approval or user-input request.
                    req_key = f"w{self.worker_id}:{msg['id']}" if self.primary is not self else str(msg["id"])
                    pending = self._pending_request(msg["id"], msg["method"], msg.get("params", {}), request_key=req_key)
                    self.pending_approvals[req_key] = pending
                    self._approval_owners[req_key] = self
                    await self.broadcast({
                        "type": "approval_request",
                        "requestId": req_key,
                        "method": msg["method"],
                        "kind": pending["kind"],
                        "params": msg.get("params", {}),
                    })
                elif "method" in msg:
                    params = msg.get("params") or {}
                    if not isinstance(params, dict):
                        params = {}
                    tid = params.get("threadId") or (params.get("thread") or {}).get("id")
                    if msg["method"] == "thread/tokenUsage/updated" and tid and isinstance(params.get("tokenUsage"), dict):
                        self.token_usage[tid] = {"tokenUsage": params["tokenUsage"], "turnId": params.get("turnId"),
                                                 "observedAt": time.time(), "source": "app-server"}
                    if tid:
                        invalidate_thread(tid)
                        watcher.record_notification(msg['method'], params)
                    if msg["method"].startswith(("thread/", "turn/")):
                        _FAST_CACHE.pop("threads_base", None)
                    if self.on_notification:
                        try:
                            self.on_notification(self, msg["method"], params)
                        except Exception:
                            pass
                    await self.broadcast({
                        "type": "rpc_notification",
                        "method": msg["method"],
                        "params": msg.get("params", {}),
                    })
        except asyncio.CancelledError:
            pass
        except Exception as e:
            await self.broadcast({"type": "bridge_error", "message": str(e)})
        finally:
            self.initialized = False
            for fut in self.pending.values():
                if not fut.done():
                    fut.set_exception(RuntimeError("Codex app-server disconnected"))
            self.pending.clear()
            if self.on_disconnected:
                try:
                    self.on_disconnected(self)
                except Exception:
                    pass

    async def _raw_notify(self, method: str, params: Dict[str, Any]):
        if not self.proc or not self.proc.stdin:
            raise RuntimeError("app-server not running")
        payload = json.dumps({"jsonrpc": "2.0", "method": method, "params": params}) + "\n"
        self.proc.stdin.write(payload.encode("utf-8"))
        await self.proc.stdin.drain()

    async def _raw_request(self, method: str, params: Optional[Dict[str, Any]] = None, timeout: float = 30.0) -> Any:
        if not self.proc or not self.proc.stdin:
            raise RuntimeError("app-server not running")
        req_id = self.next_id
        self.next_id += 1
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self.pending[req_id] = fut
        try:
            async with asyncio.timeout(timeout):
                payload = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}) + "\n"
                self.proc.stdin.write(payload.encode("utf-8"))
                await self.proc.stdin.drain()
                return await fut
        finally:
            self.pending.pop(req_id, None)
            if not fut.done():
                fut.cancel()

    async def request(self, method: str, params: Optional[Dict[str, Any]] = None, timeout: float = 30.0) -> Any:
        if not self.initialized or not self.proc or self.proc.returncode is not None:
            await self.start()
        return await self._raw_request(method, params, timeout=timeout)

    async def respond_approval(self, request_key: str, response_payload: Dict[str, Any]):
        owner = self._approval_owners.get(request_key)
        if owner is not None and owner is not self:
            return await owner.respond_approval(request_key, response_payload)
        req = self.pending_approvals.get(request_key)
        if not req:
            raise HTTPException(status_code=404, detail="Approval request not found or already resolved")
        if req["kind"] == "unsupported":
            raise HTTPException(status_code=409, detail="This request type is not supported by the mobile controls")
        if request_key in self._responding_requests:
            raise HTTPException(status_code=409, detail="A response for this request is already being sent")
        if not isinstance(response_payload, dict):
            raise HTTPException(status_code=400, detail="Response must be a JSON object")
        if req["kind"] == "permissions":
            _validate_permission_response(req.get("params", {}).get("permissions"), response_payload)
        elif req["kind"] == "user_input":
            questions = req.get("params", {}).get("questions", [])
            question_ids = {q.get("id") for q in questions if isinstance(q, dict) and isinstance(q.get("id"), str)}
            answers = response_payload.get("answers")
            if (set(response_payload) != {"answers"} or not question_ids or
                    not isinstance(answers, dict) or set(answers) != question_ids):
                raise HTTPException(status_code=400, detail="Provide an answer for each requested question")
            for answer in answers.values():
                values = answer.get("answers") if isinstance(answer, dict) else None
                if (not isinstance(values, list) or not values or len(values) > 20 or
                        any(not isinstance(value, str) or not value.strip() or len(value) > 4000 for value in values)):
                    raise HTTPException(status_code=400, detail="Answers must be non-empty lists of short text values")
        else:
            if (set(response_payload) != {"decision"} or
                    response_payload.get("decision") is None):
                raise HTTPException(status_code=400, detail="Unsupported approval decision")
            _validate_approval_response(req["method"], response_payload)
        if not self.proc or not self.proc.stdin:
            raise HTTPException(status_code=503, detail="app-server not running")
        msg = {"jsonrpc": "2.0", "id": req["id"], "result": response_payload}
        self._responding_requests.add(request_key)
        try:
            self.proc.stdin.write((json.dumps(msg) + "\n").encode("utf-8"))
            await self.proc.stdin.drain()
        except Exception:
            # Keep the request visible so the caller can retry after recovery.
            raise HTTPException(status_code=503, detail="Could not send the response to Codex")
        finally:
            self._responding_requests.discard(request_key)
        self.pending_approvals.pop(request_key, None)
        self._approval_owners.pop(request_key, None)
        if self.on_approval_resolved:
            try:
                self.on_approval_resolved(self, request_key)
            except Exception:
                pass
        await self.broadcast({"type": "approval_resolved", "requestId": request_key})

    def add_client(self, ws: WebSocket):
        self.ws_clients.add(ws)
        self._ws_queues[ws] = asyncio.Queue(maxsize=256)
        self._ws_bytes[ws] = 0
        self._ws_tasks[ws] = asyncio.create_task(self._send_loop(ws, self._ws_queues[ws]))

    def remove_client(self, ws: WebSocket):
        self.ws_clients.discard(ws)
        self._ws_queues.pop(ws, None)
        self._ws_bytes.pop(ws, None)
        task = self._ws_tasks.pop(ws, None)
        if task and task is not asyncio.current_task():
            task.cancel()

    async def _send_loop(self, ws: WebSocket, queue: asyncio.Queue):
        try:
            while True:
                txt, size = await queue.get()
                await asyncio.wait_for(ws.send_text(txt), timeout=5.0)
                self._ws_bytes[ws] -= size
        except Exception:
            pass
        finally:
            self.remove_client(ws)
            try:
                await asyncio.wait_for(ws.close(code=1013), timeout=1.0)
            except Exception:
                pass

    def _enqueue(self, ws: WebSocket, txt: str):
        queue = self._ws_queues.get(ws)
        if queue is None:
            return
        size = len(txt.encode("utf-8"))
        if queue.full() or self._ws_bytes[ws] + size > 8 * 1024 * 1024:
            # Reconnect and fetch a snapshot instead of silently losing deltas.
            self.remove_client(ws)
            asyncio.create_task(self._close_client(ws))
            return
        self._ws_bytes[ws] += size
        queue.put_nowait((txt, size))

    async def _close_client(self, ws: WebSocket):
        try:
            await asyncio.wait_for(ws.close(code=1013), timeout=1.0)
        except Exception:
            pass

    async def broadcast(self, event: Dict[str, Any]):
        if self.primary is not self:
            return await self.primary.broadcast(event)
        tid = event.get('threadId') or (event.get('params') or {}).get('threadId')
        if tid:
            event = {**event, 'syncRevision': _SYNC_REVISIONS.get(tid, 0), 'syncEpoch': _SYNC_EPOCH}
        if self.ws_clients:
            txt = json.dumps(event, ensure_ascii=False)
            for ws in list(self.ws_clients):
                self._enqueue(ws, txt)


class _WorkerSession:
    """Tracks an active write operation on a ThreadWorkerPool worker."""

    def __init__(self, pool: "ThreadWorkerPool", worker: CodexAppServerBridge, thread_id: Optional[str]):
        self.pool = pool
        self.worker = worker
        self.thread_id = thread_id

    def rebind(self, new_thread_id: str):
        old_tid = self.thread_id
        self.thread_id = new_thread_id
        self.pool.bind(self.worker, new_thread_id, old_thread_id=old_tid)

    def mark_persisted(self):
        self.pool._persisted_workers.add(self.worker.worker_id)

    def mark_turn_started(self, turn_id: Optional[str]):
        self.pool.mark_turn_started(self.worker, turn_id)

    def compact_seq(self) -> int:
        return self.pool._compact_seq.get(self.worker.worker_id, 0)

    def mark_compacting(self, thread_id: str, before_seq: int):
        self.pool.mark_compacting(self.worker, thread_id, before_seq)


class ThreadWorkerPool:
    """Runs thread-mutating RPCs in isolated per-thread `app-server` workers that release locks when idle."""

    POST_TURN_RELEASE_DELAY = 0.35
    DRAFT_IDLE_TTL = 300.0
    MAX_DRAFT_WORKERS = 3

    def __init__(self, primary: CodexAppServerBridge):
        self.primary = primary
        self.workers: Dict[str, CodexAppServerBridge] = {}
        self._worker_threads: Dict[int, Set[str]] = {}
        self._busy_ops: Dict[int, int] = {}
        self._active_turns: Dict[int, Set[str]] = {}
        self._finished_turns: Dict[int, Set[str]] = {}
        self._compact_seq: Dict[int, int] = {}
        self._persisted_workers: Set[int] = set()
        self._release_tasks: Dict[int, asyncio.Task] = {}
        self._closing: Dict[int, asyncio.Future] = {}
        self._standby: Optional[CodexAppServerBridge] = None
        self._standby_lock = asyncio.Lock()
        self._standby_task: Optional[asyncio.Task] = None
        self._thread_locks: Dict[str, asyncio.Lock] = {}
        self._worker_locks: Dict[int, asyncio.Lock] = {}
        self._next_worker_id = 1

    def _alloc_worker(self) -> CodexAppServerBridge:
        wid = self._next_worker_id
        self._next_worker_id += 1
        w = CodexAppServerBridge(primary=self.primary, worker_id=wid)
        w.on_notification = self._on_notification
        w.on_approval_resolved = self._on_approval_resolved
        w.on_disconnected = self._on_disconnected
        self._worker_threads[wid] = set()
        self._busy_ops[wid] = 0
        self._active_turns[wid] = set()
        self._finished_turns[wid] = set()
        self._compact_seq[wid] = 0
        self._worker_locks[wid] = asyncio.Lock()
        return w

    def _worker_lock(self, worker: CodexAppServerBridge) -> asyncio.Lock:
        return self._worker_locks.setdefault(worker.worker_id, asyncio.Lock())

    def _thread_lock(self, thread_id: Optional[str]) -> asyncio.Lock:
        key = thread_id or "__new__"
        lock = self._thread_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._thread_locks[key] = lock
        return lock

    async def ensure_standby(self):
        async with self._standby_lock:
            if (self._standby and self._standby.initialized and
                    self._standby.proc and self._standby.proc.returncode is None):
                return
            stale = self._standby
            self._standby = None
            if stale is not None:
                await self._close_worker(stale)
            w = self._alloc_worker()
            try:
                await w.start()
                self._standby = w
            except BaseException:
                await self._close_worker(w)
                raise

    def _schedule_standby(self):
        if not self._standby_task or self._standby_task.done():
            self._standby_task = asyncio.create_task(self.ensure_standby())
            self._standby_task.add_done_callback(self._consume_standby_task)

    @staticmethod
    def _consume_standby_task(task: asyncio.Task):
        try:
            task.exception()
        except (asyncio.CancelledError, Exception):
            pass

    async def _pop_or_start_worker(self) -> CodexAppServerBridge:
        w: Optional[CodexAppServerBridge] = None
        stale: Optional[CodexAppServerBridge] = None
        async with self._standby_lock:
            cand = self._standby
            self._standby = None
            if cand and cand.initialized and cand.proc and cand.proc.returncode is None:
                w = cand
            else:
                stale = cand
        if stale is not None:
            await self._close_worker(stale)
        if w is None:
            w = self._alloc_worker()
            try:
                await w.start()
            except BaseException:
                await self._close_worker(w)
                raise
        self._schedule_standby()
        return w

    def get(self, thread_id: str) -> Optional[CodexAppServerBridge]:
        w = self.workers.get(thread_id)
        if w and w.worker_id not in self._closing and w.initialized and w.proc and w.proc.returncode is None:
            return w
        if w and w.worker_id not in self._closing:
            asyncio.create_task(self._close_worker(w))
        return None

    def bind(self, worker: CodexAppServerBridge, thread_id: str, old_thread_id: Optional[str] = None):
        wid = worker.worker_id
        if old_thread_id and old_thread_id != thread_id and self.workers.get(old_thread_id) is worker:
            self.workers.pop(old_thread_id, None)
            self._worker_threads.get(wid, set()).discard(old_thread_id)
        self.workers[thread_id] = worker
        self._worker_threads.setdefault(wid, set()).add(thread_id)

    def _cancel_release(self, wid: int):
        task = self._release_tasks.pop(wid, None)
        if task and not task.done() and task is not asyncio.current_task():
            task.cancel()

    def _worker_has_approvals(self, worker: CodexAppServerBridge) -> bool:
        return any(owner is worker for owner in self.primary._approval_owners.values())

    def mark_turn_started(self, worker: CodexAppServerBridge, turn_id: Optional[str]):
        wid = worker.worker_id
        self._persisted_workers.add(wid)
        if not turn_id:
            return
        if turn_id in self._finished_turns.get(wid, set()):
            return
        self._cancel_release(wid)
        self._active_turns.setdefault(wid, set()).add(turn_id)

    def mark_compacting(self, worker: CodexAppServerBridge, thread_id: str, before_seq: int):
        wid = worker.worker_id
        self._persisted_workers.add(wid)
        if self._compact_seq.get(wid, 0) > before_seq:
            return
        self._cancel_release(wid)
        self._active_turns.setdefault(wid, set()).add(f"compact:{thread_id}")

    def _on_notification(self, worker: CodexAppServerBridge, method: str, params: Dict[str, Any]):
        wid = worker.worker_id
        if wid in self._closing:
            return
        tid = params.get("threadId") or (params.get("thread") or {}).get("id")
        if method == "turn/started":
            turn_id = (params.get("turn") or {}).get("id") or params.get("turnId")
            self.mark_turn_started(worker, turn_id)
        elif method in ("turn/completed", "turn/aborted", "turn/failed"):
            self._persisted_workers.add(wid)
            turn_id = (params.get("turn") or {}).get("id") or params.get("turnId")
            active = self._active_turns.setdefault(wid, set())
            if turn_id:
                self._finished_turns.setdefault(wid, set()).add(turn_id)
                active.discard(turn_id)
            else:
                active.clear()
            if tid:
                active.discard(f"compact:{tid}")
            self._maybe_schedule_release(worker)
        elif method == "thread/compacted":
            self._persisted_workers.add(wid)
            self._compact_seq[wid] = self._compact_seq.get(wid, 0) + 1
            if tid:
                self._active_turns.setdefault(wid, set()).discard(f"compact:{tid}")
            self._maybe_schedule_release(worker)
        elif method == "error" and not params.get("willRetry", False):
            turn_id = params.get("turnId") or (params.get("turn") or {}).get("id")
            active = self._active_turns.setdefault(wid, set())
            if turn_id:
                self._finished_turns.setdefault(wid, set()).add(turn_id)
                active.discard(turn_id)
            else:
                active.clear()
            if tid:
                active.discard(f"compact:{tid}")
            self._maybe_schedule_release(worker)

    def _on_approval_resolved(self, worker: CodexAppServerBridge, _req_key: str):
        self._maybe_schedule_release(worker)

    def _on_disconnected(self, worker: CodexAppServerBridge):
        if worker.worker_id not in self._closing:
            asyncio.create_task(self._close_worker(worker))

    def _maybe_schedule_release(self, worker: CodexAppServerBridge, delay: Optional[float] = None):
        wid = worker.worker_id
        if wid in self._closing:
            return
        if self._busy_ops.get(wid, 0) > 0:
            return
        if self._active_turns.get(wid):
            return
        if self._worker_has_approvals(worker):
            return
        if delay is None:
            delay = self.POST_TURN_RELEASE_DELAY if wid in self._persisted_workers else self.DRAFT_IDLE_TTL
        self._cancel_release(wid)
        self._release_tasks[wid] = asyncio.create_task(self._delayed_release(worker, delay))

    async def _delayed_release(self, worker: CodexAppServerBridge, delay: float):
        try:
            await asyncio.sleep(delay)
        except asyncio.CancelledError:
            return
        wid = worker.worker_id
        if (self._busy_ops.get(wid, 0) > 0 or self._active_turns.get(wid) or
                self._worker_has_approvals(worker)):
            return
        await self._close_worker(worker)

    async def _close_worker(self, worker: CodexAppServerBridge):
        wid = worker.worker_id
        if self._standby is worker:
            self._standby = None
        existing_close = self._closing.get(wid)
        if existing_close and not existing_close.done():
            await asyncio.shield(existing_close)
            return
        self._cancel_release(wid)
        fut = asyncio.get_running_loop().create_future()
        self._closing[wid] = fut
        try:
            for tid in list(self._worker_threads.get(wid, set())):
                if self.workers.get(tid) is worker:
                    self.workers.pop(tid, None)
            await worker._cleanup_proc()
        finally:
            self._worker_threads.pop(wid, None)
            self._busy_ops.pop(wid, None)
            self._active_turns.pop(wid, None)
            self._finished_turns.pop(wid, None)
            self._compact_seq.pop(wid, None)
            self._worker_locks.pop(wid, None)
            self._persisted_workers.discard(wid)
            self._closing.pop(wid, None)
            if not fut.done():
                fut.set_result(None)

    async def _prune_draft_workers(self):
        drafts: List[CodexAppServerBridge] = []
        seen: Set[int] = set()
        for w in list(self.workers.values()):
            wid = w.worker_id
            if wid in seen or wid in self._persisted_workers or wid in self._closing:
                continue
            seen.add(wid)
            if self._busy_ops.get(wid, 0) == 0 and not self._active_turns.get(wid):
                drafts.append(w)
        while len(drafts) >= self.MAX_DRAFT_WORKERS:
            await self._close_worker(drafts.pop(0))

    @asynccontextmanager
    async def session(self, thread_id: Optional[str] = None, mark_persisted: bool = False):
        thread_lock = self._thread_lock(thread_id)
        await thread_lock.acquire()
        worker: Optional[CodexAppServerBridge] = None
        wid: Optional[int] = None
        worker_lock: Optional[asyncio.Lock] = None
        worker_lock_acquired = False
        try:
            if thread_id:
                existing = self.workers.get(thread_id)
                if existing:
                    wid = existing.worker_id
                    if wid in self._closing:
                        await asyncio.shield(self._closing[wid])
                    elif existing.initialized and existing.proc and existing.proc.returncode is None:
                        self._cancel_release(wid)
                        worker = existing
                    else:
                        await self._close_worker(existing)
            if worker is None:
                if thread_id is None:
                    await self._prune_draft_workers()
                worker = await self._pop_or_start_worker()
                if thread_id:
                    self.bind(worker, thread_id)
            wid = worker.worker_id
            worker_lock = self._worker_lock(worker)
            await worker_lock.acquire()
            worker_lock_acquired = True
            self._cancel_release(wid)
            self._busy_ops[wid] = self._busy_ops.get(wid, 0) + 1
            if mark_persisted:
                self._persisted_workers.add(wid)
            sess = _WorkerSession(self, worker, thread_id)
            yield sess
        finally:
            if worker is not None and wid is not None:
                self._busy_ops[wid] = max(0, self._busy_ops.get(wid, 1) - 1)
                self._maybe_schedule_release(worker)
            if worker_lock_acquired and worker_lock is not None:
                worker_lock.release()
            thread_lock.release()

    async def release_thread(self, thread_id: str) -> bool:
        async with self._thread_lock(thread_id):
            worker = self.workers.get(thread_id)
            if not worker:
                return False
            wid = worker.worker_id
            if self._active_turns.get(wid) or self._busy_ops.get(wid, 0) > 0:
                return False
            await self._close_worker(worker)
            return True

    async def release_all(self):
        standby_task = self._standby_task
        self._standby_task = None
        if standby_task and not standby_task.done():
            standby_task.cancel()
        release_tasks = list(self._release_tasks.values())
        self._release_tasks.clear()
        for task in release_tasks:
            if not task.done():
                task.cancel()
        standby = self._standby
        self._standby = None
        workers = {id(w): w for w in self.workers.values()}.values()
        tasks = [self._close_worker(w) for w in workers]
        if standby is not None:
            tasks.append(self._close_worker(standby))
        if standby_task is not None:
            tasks.append(asyncio.gather(standby_task, return_exceptions=True))
        if release_tasks:
            tasks.append(asyncio.gather(*release_tasks, return_exceptions=True))
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


class TunnelManager:
    """Manages optional cloudflared quick tunnel for 4G/5G remote access."""

    def __init__(self):
        self.proc: Optional[subprocess.Popen] = None
        self.url: Optional[str] = None
        self.error: Optional[str] = None
        self.starting: bool = False
        self._reader_task: Optional[asyncio.Task] = None

    async def start(self, port: int) -> Dict[str, Any]:
        if self.proc and self.proc.poll() is None and self.url:
            return {"running": True, "url": self.url}
        exe = find_cloudflared()
        if not exe:
            self.error = "cloudflared.exe not found"
            return {"running": False, "error": self.error}
        await self.stop()
        self.error = None
        self.url = None
        self.starting = True
        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(
            [exe, "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creation_flags,
        )
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 18.0
        pattern = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
        while loop.time() < deadline:
            if self.proc.poll() is not None:
                self.error = "cloudflared exited unexpectedly"
                self.starting = False
                return {"running": False, "error": self.error}
            line = await asyncio.to_thread(self.proc.stdout.readline)
            if line:
                m = pattern.search(line)
                if m:
                    self.url = m.group(0)
                    self.starting = False
                    self._reader_task = asyncio.create_task(self._drain_output())
                    return {"running": True, "url": self.url}
            await asyncio.sleep(0.05)
        self.starting = False
        self.error = "Timed out waiting for Cloudflare tunnel URL"
        await self.stop()
        return {"running": False, "error": self.error}

    async def _drain_output(self):
        try:
            while self.proc and self.proc.poll() is None:
                line = await asyncio.to_thread(self.proc.stdout.readline)
                if not line:
                    break
        except Exception:
            pass

    async def stop(self):
        if self._reader_task and not self._reader_task.done():
            self._reader_task.cancel()
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.terminate()
            except Exception:
                pass
        self.proc = None
        self.url = None
        self.starting = False

    def status(self) -> Dict[str, Any]:
        alive = bool(self.proc and self.proc.poll() is None)
        if not alive:
            self.url = None
        return {
            "available": bool(find_cloudflared()),
            "running": alive and bool(self.url),
            "url": self.url if alive else None,
            "error": self.error,
        }


def _to_camel_type(t: str) -> str:
    if not t:
        return "unknown"
    return t[0].lower() + t[1:]


def _format_cmd_val(cmd: Any) -> str:
    if isinstance(cmd, list):
        return " ".join(str(x) for x in cmd)
    return str(cmd or "")


def normalize_rollout_item(it: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize rollout `.jsonl` PascalCase/snake_case item_completed items into camelCase ThreadItem shape."""
    if not isinstance(it, dict):
        return {}
    raw_type = it.get("type", "")
    t = _to_camel_type(raw_type)
    out: Dict[str, Any] = {"type": t, "id": it.get("id")}

    if t == "userMessage":
        out["content"] = it.get("content", [])
    elif t == "agentMessage":
        if "text" in it and it.get("text") is not None:
            out["text"] = it.get("text", "")
        else:
            parts = []
            for c in it.get("content", []) or []:
                if isinstance(c, dict) and c.get("text"):
                    parts.append(str(c["text"]))
            out["text"] = "\n".join(parts)
        out["phase"] = it.get("phase")
    elif t == "reasoning":
        out["summary"] = it.get("summary") if "summary" in it else (it.get("summary_text") or [])
        out["content"] = it.get("content") if "content" in it else (it.get("raw_content") or [])
    elif t == "commandExecution":
        out["command"] = _format_cmd_val(it.get("command"))
        out["cwd"] = it.get("cwd")
        out["status"] = it.get("status", "completed")
        out["aggregatedOutput"] = it.get("aggregatedOutput") if "aggregatedOutput" in it else (it.get("aggregated_output") or "")
        out["exitCode"] = it.get("exitCode") if "exitCode" in it else it.get("exit_code")
        out["durationMs"] = it.get("durationMs") if "durationMs" in it else it.get("duration")
    elif t == "fileChange":
        changes = it.get("changes")
        if isinstance(changes, dict):
            norm_changes = []
            for path_k, info in changes.items():
                if isinstance(info, dict):
                    norm_changes.append({
                        "kind": info.get("type") or info.get("kind") or "update",
                        "path": path_k,
                        "diff": info.get("unified_diff") or info.get("diff") or info.get("content") or "",
                    })
            out["changes"] = norm_changes
        else:
            out["changes"] = changes or []
        out["status"] = it.get("status", "completed")
    elif t in ("mcpToolCall", "dynamicToolCall"):
        out["server"] = it.get("server")
        out["tool"] = it.get("tool")
        out["status"] = it.get("status", "completed")
        out["arguments"] = it.get("arguments")
        out["result"] = it.get("result")
        out["error"] = it.get("error")
        out["durationMs"] = it.get("durationMs") if "durationMs" in it else it.get("duration")
    elif t == "subAgentActivity":
        out["kind"] = it.get("kind")
        out["model"] = it.get("model")
        out["reasoningEffort"] = it.get("reasoningEffort") or it.get("reasoning_effort")
        out["agentThreadId"] = it.get("agentThreadId") or it.get("agent_thread_id")
        out["agentPath"] = it.get("agentPath") or it.get("agent_path")
    elif t == "collabAgentToolCall":
        out["tool"] = it.get("tool")
        out["status"] = it.get("status")
        out["senderThreadId"] = it.get("senderThreadId") or it.get("sender_thread_id")
        out["receiverThreadIds"] = it.get("receiverThreadIds") or it.get("receiver_thread_ids") or []
        out["prompt"] = it.get("prompt")
        out["agentsStates"] = it.get("agentsStates") or it.get("agents_states")
    elif t == "imageView":
        out["path"] = it.get("path")
    elif t == "webSearch":
        out["query"] = it.get("query")
        out["action"] = it.get("action")
    elif t == "plan":
        out["text"] = it.get("text", "")
    else:
        for k, v in it.items():
            if k not in out:
                out[k] = v
    return out


class RolloutWatcher:
    """Watches Desktop rollout .jsonl files so PC Desktop activity streams live to the phone."""

    UUID_RE = re.compile(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$")

    def __init__(self, bridge: CodexAppServerBridge):
        self.bridge = bridge
        self.watched_threads: Dict[str, Dict[str, Any]] = {}
        self.active_threads: Dict[str, str] = {}
        self.task: Optional[asyncio.Task] = None
        self._last_scan: float = 0.0
        self.live_turns: Dict[str, List[Dict[str, Any]]] = {}
        self.current_turn: Dict[str, str] = {}
        self._read_locks: Dict[str, asyncio.Lock] = {}

    async def read_records(self, thread_id: str, info: Dict[str, Any]) -> List[Dict[str, Any]]:
        # The watcher loop and an HTTP snapshot can drain the same append-only file concurrently.
        # Serialize offset changes per rollout so neither reader can skip records or regress offsets.
        lock = self._read_locks.setdefault(thread_id, asyncio.Lock())
        async with lock:
            return await asyncio.to_thread(self._read_records, info)

    def record_notification(self, method, params):
        tid = params.get('threadId')
        if not tid:
            return
        turn = params.get('turn') or {}
        turn_id = turn.get('id') or params.get('turnId') or self.current_turn.get(tid)
        if method == 'turn/started' and turn_id:
            self.current_turn[tid] = turn_id
        if not turn_id:
            return
        turns = self.live_turns.setdefault(tid, [])
        if not any(t.get('id') == turn_id for t in turns):
            turns.append({'id': turn_id, 'items': []})
            del turns[:-8]
        current = next(t for t in turns if t['id'] == turn_id)
        if method in ('turn/started', 'turn/completed'):
            current.update({k: copy.deepcopy(v) for k, v in turn.items() if k != 'items'})
            current['status'] = turn.get('status') or ('inProgress' if method == 'turn/started' else 'completed')
            for item in turn.get('items', []):
                self.record_notification('item/completed', {'threadId': tid, 'turnId': turn_id, 'item': item})
        item = params.get('item')
        if method in ('item/started', 'item/completed') and isinstance(item, dict):
            items = current['items']
            prior = next((i for i in items if i.get('id') == item.get('id')), None)
            if prior is None:
                items.append(copy.deepcopy(item))
            else:
                prior.update(copy.deepcopy(item))
        elif method.endswith('/delta') and params.get('itemId'):
            items = current['items']
            item_id = params['itemId']
            field, kind = ('aggregatedOutput', 'commandExecution') if 'commandExecution' in method else ('text', 'agentMessage')
            prior = next((i for i in items if i.get('id') == item_id), None)
            if prior is None:
                prior = {'id': item_id, 'type': kind, field: ''}
                items.append(prior)
            prior[field] = str(prior.get(field) or '') + str(params.get('delta') or '')

    def watch(self, thread_id: str, path: Optional[str], start_at_end: bool = True):
        if not path or not os.path.exists(path):
            return
        if thread_id in self.watched_threads and self.watched_threads[thread_id]["path"] == path:
            return
        size = 0
        if start_at_end:
            try:
                size = os.path.getsize(path)
            except OSError:
                size = 0
        self.watched_threads[thread_id] = {"path": path, "offset": size}

    def scan_recent_sessions(self):
        sessions_dir = CODEX_HOME / "sessions"
        if not sessions_dir.exists():
            return
        now = time.time()
        try:
            # Check recent day folders quickly (up to 3 newest date subdirs)
            for y_dir in sorted(sessions_dir.iterdir(), reverse=True)[:2]:
                if not y_dir.is_dir():
                    continue
                for m_dir in sorted(y_dir.iterdir(), reverse=True)[:2]:
                    if not m_dir.is_dir():
                        continue
                    for d_dir in sorted(m_dir.iterdir(), reverse=True)[:3]:
                        if not d_dir.is_dir():
                            continue
                        for fpath in d_dir.glob("*.jsonl"):
                            try:
                                st = fpath.stat()
                            except OSError:
                                continue
                            if now - st.st_mtime > 600:
                                continue
                            m = self.UUID_RE.search(fpath.name)
                            if not m:
                                continue
                            tid = m.group(1)
                            if tid not in self.watched_threads:
                                # Start at end for already-idle old files, 0 if brand new (<10s old)
                                start_end = (now - st.st_ctime) > 10.0
                                self.watch(tid, str(fpath), start_at_end=start_end)
        except Exception:
            pass

    def start(self):
        if not self.task or self.task.done():
            self.task = asyncio.create_task(self._loop())

    async def _loop(self):
        last_db_sig = _threads_db_sig()
        db_dirty = False
        last_notice = 0.0
        try:
            while True:
                await asyncio.sleep(0.05)
                now = time.time()
                if now - self._last_scan > 1.5:
                    self._last_scan = now
                    await asyncio.to_thread(self.scan_recent_sessions)
                cur_db_sig = _threads_db_sig()
                if cur_db_sig != last_db_sig:
                    last_db_sig = cur_db_sig
                    _FAST_CACHE.pop("threads_base", None)
                    db_dirty = True
                if db_dirty and time.monotonic() - last_notice >= 0.75:
                    db_dirty = False
                    last_notice = time.monotonic()
                    await self.bridge.broadcast({"type": "threads_changed"})
                for tid, info in list(self.watched_threads.items()):
                    p = info["path"]
                    try:
                        size = os.path.getsize(p)
                    except OSError:
                        continue
                    if size == info["offset"]:
                        continue
                    invalidate_thread(tid)
                    records = await self.read_records(tid, info)
                    for obj in records:
                        await self._process_record(tid, obj)
                    await self.bridge.broadcast({'type': 'thread_changed', 'threadId': tid})
        except asyncio.CancelledError:
            pass

    @staticmethod
    def _read_records(info: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Keep byte offsets at complete lines; writers can append in pieces."""
        records = []
        try:
            with open(info["path"], "rb") as f:
                if os.fstat(f.fileno()).st_size < info["offset"]:
                    info["offset"] = 0
                f.seek(info["offset"])
                start = f.tell()
                while f.tell() - start < 2 * 1024 * 1024:
                    line = f.readline()
                    if not line or not line.endswith(b"\n"):
                        break
                    info["offset"] = f.tell()
                    try:
                        obj = json.loads(line)
                        if isinstance(obj, dict):
                            records.append(obj)
                    except (ValueError, UnicodeError):
                        continue
        except OSError:
            pass
        return records

    async def _process_record(self, tid: str, obj: Dict[str, Any]):
        otype = obj.get("type")
        payload = obj.get('payload') or {}
        if not isinstance(payload, dict):
            return
        if otype == 'turn_context' and payload.get('turn_id'):
            self.current_turn[tid] = payload['turn_id']
            return
        if otype == "event_msg":
            payload = obj.get("payload", {})
            if not isinstance(payload, dict):
                return
            pt = payload.get("type")
            if pt == "task_started":
                self.active_threads[tid] = "Codex working..."
                self.record_notification('turn/started', {'threadId': tid, 'turn': {'id': payload.get('turn_id'), 'status': 'inProgress'}})
            elif pt in ("task_complete", "turn_aborted"):
                self.active_threads.pop(tid, None)
                self.record_notification('turn/completed', {'threadId': tid, 'turn': {'id': payload.get('turn_id') or self.current_turn.get(tid), 'status': 'aborted' if pt == 'turn_aborted' else 'completed'}})
            elif pt == "item_completed":
                raw_it = payload.get("item", {})
                norm_it = normalize_rollout_item(raw_it)
                self.record_notification('item/completed', {'threadId': tid, 'turnId': payload.get('turn_id'), 'item': norm_it})
                it_type = norm_it.get("type")
                if it_type == "commandExecution":
                    self.active_threads[tid] = "Finished command, continuing..."
                elif it_type == "reasoning":
                    self.active_threads[tid] = "Thinking..."
                elif it_type == "subAgentActivity":
                    self.active_threads[tid] = f"Subagent: {norm_it.get('kind') or 'running'}"
                await self.bridge.broadcast({
                    "type": "rollout_event",
                    "threadId": tid,
                    "turnId": payload.get("turn_id"),
                    "event": payload,
                    "normalizedItem": norm_it,
                })
                return

            if pt in (
                "task_started", "task_complete", "turn_aborted", "token_count",
                "agent_message", "agent_reasoning", "exec_command_begin", "exec_command_end",
                "mcp_tool_call_begin", "mcp_tool_call_end", "patch_apply_begin", "patch_apply_end",
                "web_search_begin", "web_search_end", "error", "warning",
            ):
                await self.bridge.broadcast({
                    "type": "rollout_event",
                    "threadId": tid,
                    "turnId": payload.get("turn_id"),
                    "event": payload,
                })
        elif otype == "response_item":
            pl = obj.get("payload", {})
            if not isinstance(pl, dict):
                return
            rt = pl.get("type")
            if rt == 'message' and pl.get('role') in ('user', 'assistant'):
                role = pl['role']
                parts = [dict(part, type='text') if part.get('type') in ('input_text', 'output_text', 'text') else part for part in pl.get('content', []) if isinstance(part, dict)]
                item = {'id': pl.get('id') or 'rollout-' + hashlib.sha256(json.dumps(pl, sort_keys=True).encode()).hexdigest()[:24], 'type': 'userMessage' if role == 'user' else 'agentMessage'}
                if role == 'user':
                    item['content'] = parts
                else:
                    item['text'] = '\n'.join(p.get('text', '') for p in parts)
                turn_id = self.current_turn.get(tid)
                self.record_notification('item/completed', {'threadId': tid, 'turnId': turn_id, 'item': item})
                await self.bridge.broadcast({'type': 'rpc_notification', 'method': 'item/completed', 'params': {'threadId': tid, 'turnId': turn_id, 'item': item}})
                await self.bridge.broadcast({'type': 'thread_changed', 'threadId': tid})
                return
            label = None
            if rt == "custom_tool_call":
                label = f"Calling {pl.get('name') or 'tool'}..."
            elif rt == "function_call":
                label = f"Calling {pl.get('name') or 'function'}..."
            elif rt == "web_search_call":
                label = "Searching the web..."
            elif rt == "reasoning":
                label = "Thinking..."
            elif rt == "message" and pl.get("role") == "assistant":
                label = "Writing response..."
            if label:
                self.active_threads[tid] = label
                await self.bridge.broadcast({
                    "type": "rollout_activity",
                    "threadId": tid,
                    "statusText": label,
                    "responseType": rt,
                })


bridge = CodexAppServerBridge()
worker_pool = ThreadWorkerPool(bridge)
tunnel = TunnelManager()
watcher = RolloutWatcher(bridge)

app = FastAPI(title="Codex Remote Control")
app.add_middleware(GZipMiddleware, minimum_size=500)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(RuntimeError)
async def runtime_error_handler(request: Request, exc: RuntimeError):
    return JSONResponse(status_code=400, content={"detail": str(exc)})


@app.exception_handler(TimeoutError)
async def timeout_error_handler(request: Request, exc: TimeoutError):
    return JSONResponse(status_code=504, content={"detail": "Backend request timed out; check thread status before retrying"})


def extract_token(request: Request) -> Optional[str]:
    auth = request.headers.get("Authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    if request.cookies.get("codex_remote_token"):
        return request.cookies.get("codex_remote_token")
    if request.query_params.get("token"):
        return request.query_params.get("token")
    return None


def require_auth(request: Request):
    # Allow explicit pairing/auth via token or cookie; allow localhost PC browser seamless access to pairing info only
    token = extract_token(request)
    if is_authorized(token):
        return
    if is_localhost_request(request.client.host if request.client else None):
        return
    raise HTTPException(status_code=401, detail="Unauthorized: PIN login required")


async def _refresh_settings_cache() -> Dict[str, Any]:
    return await _singleflight("settings", _load_settings_cache)


async def _load_settings_cache() -> Dict[str, Any]:
    async def safe_req(m, p):
        try:
            return await bridge.request(m, p, timeout=8.0)
        except Exception:
            return None

    cfg, feats, provs, mcps, caps_skills, caps_plugins = await asyncio.gather(
        safe_req("config/read", {}),
        safe_req("experimentalFeature/list", {}),
        safe_req("modelProvider/list", {}),
        safe_req("mcpServerStatus/list", {"limit": 50}),
        safe_req("skills/list", {}),
        safe_req("plugin/installed", {}),
    )
    raw_cfg = (cfg or {}).get("config", {})
    slim_cfg = {
        "model": raw_cfg.get("model"),
        "review_model": raw_cfg.get("review_model"),
        "model_reasoning_effort": raw_cfg.get("model_reasoning_effort"),
        "model_provider": raw_cfg.get("model_provider"),
        "web_search": raw_cfg.get("web_search") or "live",
        "approval_policy": raw_cfg.get("approval_policy"),
        "sandbox_mode": raw_cfg.get("sandbox_mode"),
    }
    archived = await asyncio.to_thread(_read_archived_threads)

    payload = {
        "config": slim_cfg,
        "features": [
            {"name": f.get("name"), "displayName": f.get("displayName"), "description": f.get("description"), "stage": f.get("stage"), "enabled": f.get("enabled")}
            for f in (feats or {}).get("data", []) if f.get("displayName") or f.get("stage") != "removed"
        ],
        "providers": [
            {"id": p.get("id"), "name": p.get("name"), "baseUrl": p.get("baseUrl")}
            for p in (provs or {}).get("data", [])
        ],
        "mcps": [
            {"name": m.get("name"), "authStatus": m.get("authStatus"), "toolCount": len(m.get("tools") or {})}
            for m in (mcps or {}).get("data", [])
        ],
        "skills": [
            {"name": sk.get("name"), "shortDescription": sk.get("shortDescription") or sk.get("description") or "", "path": sk.get("path"), "enabled": sk.get("enabled", True)}
            for e in (caps_skills or {}).get("data", []) for sk in e.get("skills", [])
        ],
        "plugins": [
            {"id": pl.get("id"), "name": (pl.get("interface") or {}).get("displayName") or pl.get("name"), "marketplace": mp.get("name"), "enabled": pl.get("enabled", True)}
            for mp in (caps_plugins or {}).get("marketplaces", [])
            for pl in mp.get("plugins", []) if pl.get("installed")
        ],
        "archived": archived,
    }
    _FAST_CACHE["settings"] = {"val": payload, "ts": time.monotonic()}
    return payload


def _read_archived_threads():
    archived = []
    db_path = CODEX_HOME / "state_5.sqlite"
    if db_path.exists():
        try:
            conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=2.0)
            conn.row_factory = sqlite3.Row
            for r in conn.execute("SELECT id, name, title, cwd, updated_at FROM threads WHERE archived = 1 ORDER BY updated_at DESC LIMIT 30").fetchall():
                archived.append({
                    "id": r["id"],
                    "name": r["name"] or _clean_thread_preview(r["title"]) or "Untitled",
                    "cwd": str(r["cwd"] or "").replace("\\\\?\\", ""),
                    "updatedAt": r["updated_at"] or 0,
                })
            conn.close()
        except Exception:
            pass

    return archived


async def _refresh_models_cache() -> Dict[str, Any]:
    return await _singleflight("models", _load_models_cache)


async def _load_models_cache() -> Dict[str, Any]:
    res, cfg = await asyncio.gather(bridge.request("model/list", {}), bridge.request("config/read", {}))
    raw_cfg = cfg.get("config", {})
    payload = {
        "models": res.get("data", []),
        "config": {"model": raw_cfg.get("model"), "model_reasoning_effort": raw_cfg.get("model_reasoning_effort")},
    }
    _FAST_CACHE["models"] = {"val": payload, "ts": time.monotonic()}
    return payload


async def _refresh_capabilities_cache(cwd: Optional[str]) -> Dict[str, Any]:
    return await _singleflight(f"cap:{cwd or ''}", lambda: _load_capabilities_cache(cwd))


async def _load_capabilities_cache(cwd: Optional[str]) -> Dict[str, Any]:
    async def safe_req(method: str, params: Dict[str, Any]):
        try:
            return await bridge.request(method, params, timeout=8.0)
        except Exception:
            return None
    sr, pr, mr = await asyncio.gather(
        safe_req("skills/list", {"cwds": [cwd]} if cwd else {}),
        safe_req("plugin/installed", {}),
        safe_req("mcpServerStatus/list", {"limit": 50}),
    )
    payload = {
        "skills": [
            {"name": sk.get("name"), "description": sk.get("shortDescription") or sk.get("description") or "", "path": sk.get("path"), "enabled": sk.get("enabled", True)}
            for entry in (sr or {}).get("data", []) for sk in entry.get("skills", [])
        ],
        "plugins": [
            {"id": pl.get("id"), "name": (pl.get("interface") or {}).get("displayName") or pl.get("name") or pl.get("id"), "slug": pl.get("name"), "marketplace": mp.get("name", ""), "description": (pl.get("interface") or {}).get("shortDescription") or mp.get("name", "") or "", "enabled": pl.get("enabled", True)}
            for mp in (pr or {}).get("marketplaces", []) for pl in mp.get("plugins", []) if pl.get("installed")
        ],
        "mcps": [
            {"name": m.get("name"), "pluginId": m.get("pluginId"), "authStatus": m.get("authStatus"), "toolCount": len(m.get("tools") or {})}
            for m in (mr or {}).get("data", [])
        ],
    }
    _FAST_CACHE[f"cap:{cwd or ''}"] = {"val": payload, "ts": time.monotonic()}
    return payload


async def _prewarm_loop():
    await asyncio.sleep(0.2)
    while True:
        try:
            await asyncio.gather(_refresh_models_cache(), _refresh_settings_cache(), _refresh_capabilities_cache(None), return_exceptions=True)
        except Exception:
            pass
        await asyncio.sleep(25.0)


@app.on_event("startup")
async def on_startup():
    ensure_proxy_running()
    await bridge.start()
    watcher.start()
    worker_pool._schedule_standby()
    asyncio.create_task(_prewarm_loop())
    if os.environ.get("CODEX_REMOTE_TUNNEL") == "1":
        asyncio.create_task(tunnel.start(DEFAULT_PORT))


@app.on_event("shutdown")
async def on_shutdown():
    if watcher.task:
        watcher.task.cancel()
    await tunnel.stop()
    await worker_pool.release_all()
    await bridge._cleanup_proc()


@app.post("/api/auth/login")
async def api_login(request: Request):
    body = await request.json()
    pin = str(body.get("pin", "")).strip()
    token_in = str(body.get("token", "")).strip()
    if pin and hmac.compare_digest(pin, AUTH_STATE["pin"]):
        tok = make_session_token(AUTH_STATE["pin"])
    elif token_in and is_authorized(token_in):
        tok = token_in
    else:
        raise HTTPException(status_code=401, detail="Invalid PIN")
    resp = JSONResponse({"ok": True, "token": tok})
    resp.set_cookie("codex_remote_token", tok, httponly=True, samesite="lax", max_age=86400 * 30)
    return resp


@app.get("/api/auth/check")
async def api_auth_check(request: Request):
    host = request.client.host if request.client else None
    tok = extract_token(request)
    authed = is_authorized(tok) or is_localhost_request(host)
    return {
        "authenticated": authed,
        "isLocalhost": is_localhost_request(host),
    }


@app.get("/api/status")
async def api_status(request: Request):
    require_auth(request)
    host = request.client.host if request.client else None
    is_local = is_localhost_request(host)
    port = request.url.port or DEFAULT_PORT
    lan_ip, proxy = await asyncio.gather(asyncio.to_thread(get_lan_ip), asyncio.to_thread(check_proxy_health))
    token = make_session_token(AUTH_STATE["pin"])
    res: Dict[str, Any] = {
        "appServerOnline": bool(bridge.initialized and bridge.proc and bridge.proc.returncode is None),
        "proxy": proxy,
        "tunnel": tunnel.status(),
        "lanUrl": f"http://{lan_ip}:{port}",
        "localUrl": f"http://127.0.0.1:{port}",
        "pendingApprovals": list(bridge.pending_approvals.values()),
        "activeThreads": dict(watcher.active_threads),
        "syncProtocol": 2, "syncEpoch": _SYNC_EPOCH,
        "desktopDeliveryAvailable": bool(os.environ.get('CODEX_APP_TOOLS_PIPE_PATH') and os.environ.get('CODEX_THREAD_ID')),
    }
    if is_local:
        res["pin"] = AUTH_STATE["pin"]
        res["pairToken"] = token
        res["lanPairUrl"] = f"http://{lan_ip}:{port}/?pair={token}"
        if res["tunnel"].get("url"):
            res["tunnelPairUrl"] = f"{res['tunnel']['url']}/?pair={token}"
    return res


@app.post("/api/auth/rotate-pin")
async def api_rotate_pin(request: Request):
    host = request.client.host if request.client else None
    if not is_localhost_request(host):
        require_auth(request)
    AUTH_STATE["pin"] = f"{secrets.randbelow(900000) + 100000}"
    CONFIG_STATE_FILE.write_text(json.dumps(AUTH_STATE, indent=2), encoding="utf-8")
    return {"ok": True, "pin": AUTH_STATE["pin"], "pairToken": make_session_token(AUTH_STATE["pin"])}


@app.post("/api/tunnel/start")
async def api_tunnel_start(request: Request):
    require_auth(request)
    port = request.url.port or DEFAULT_PORT
    res = await tunnel.start(port)
    if res.get("running") and res.get("url"):
        token = make_session_token(AUTH_STATE["pin"])
        res["pairUrl"] = f"{res['url']}/?pair={token}"
    return res


@app.post("/api/tunnel/stop")
async def api_tunnel_stop(request: Request):
    require_auth(request)
    await tunnel.stop()
    return {"running": False}


@app.get("/api/models")
async def api_models(request: Request):
    require_auth(request)
    c = _FAST_CACHE.get("models")
    if c and (time.monotonic() - c["ts"] < 60.0):
        return c["val"]
    return await _refresh_models_cache()


def _norm_cwd(p: Optional[str]) -> str:
    s = str(p or "").strip()
    if s.startswith("\\\\?\\"):
        s = s[4:]
    return s.rstrip("\\/").lower()


def _clean_thread_preview(text: Optional[str]) -> str:
    s = str(text or "").strip()
    if "# Files mentioned by the user:" in s or "# Files pasted by the user:" in s:
        m = re.search(r"##\s*My request:\s*\n([\s\S]*)", s)
        if m:
            s = m.group(1).strip()
    s = re.sub(r"\[Image:\s*[^\]]+\]", "", s).strip()
    return s


def _read_codex_desktop_sidebar_state() -> Dict[str, Any]:
    projects: List[Dict[str, Any]] = []
    project_roots: List[Dict[str, str]] = []
    db_threads: Dict[str, Dict[str, Any]] = {}
    pinned_ids: List[str] = []
    assignments: Dict[str, str] = {}
    legacy_to_canon: Dict[str, str] = {}

    gs_path = CODEX_HOME / ".codex-global-state.json"
    if gs_path.exists():
        try:
            gs = json.loads(gs_path.read_text(encoding="utf-8"))
            for p_item in gs.get("pinned-thread-ids") or []:
                if isinstance(p_item, str) and p_item not in pinned_ids:
                    pinned_ids.append(p_item)
            migrated = gs.get("electron-owner-value:app-server-migrated-pinned-thread-ids-by-host:signed-out") or {}
            if not migrated:
                for k, v in gs.items():
                    if k.startswith("electron-owner-value:app-server-migrated-pinned-thread-ids-by-host:") and isinstance(v, dict):
                        migrated = v
                        break
            for lst in migrated.values():
                if isinstance(lst, list):
                    for tid in lst:
                        if isinstance(tid, str) and tid not in pinned_ids:
                            pinned_ids.append(tid)
            lmap = gs.get("app-server-project-id-by-legacy-project-id-by-host") or {}
            for host_map in lmap.values():
                if isinstance(host_map, dict):
                    legacy_to_canon.update(host_map)
            raw_assign = gs.get("thread-project-assignments") or {}
            for tid, info in raw_assign.items():
                if isinstance(info, dict) and info.get("projectId"):
                    assignments[tid] = legacy_to_canon.get(info["projectId"], info["projectId"])
        except Exception:
            pass

    # Merge remote pin overrides persisted in CONFIG_STATE_FILE
    remote_pins = AUTH_STATE.get("pinnedIds") or []
    remote_unpins = set(AUTH_STATE.get("unpinnedIds") or [])
    pinned_ids = [tid for tid in pinned_ids if tid not in remote_unpins]
    for tid in remote_pins:
        if tid not in pinned_ids and tid not in remote_unpins:
            pinned_ids.insert(0, tid)

    db_path = CODEX_HOME / "state_5.sqlite"
    if db_path.exists():
        try:
            uri = f"file:{db_path.as_posix()}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=2.0)
            conn.row_factory = sqlite3.Row
            cur = conn.cursor()
            for r in cur.execute("SELECT id, name, position FROM projects ORDER BY position ASC").fetchall():
                projects.append({"id": r["id"], "name": r["name"], "position": r["position"], "roots": []})
            proj_by_id = {p["id"]: p for p in projects}
            for r in cur.execute("SELECT project_id, path FROM project_roots ORDER BY position ASC").fetchall():
                rp = str(r["path"] or "").rstrip("\\/")
                if rp and r["project_id"] in proj_by_id:
                    proj_by_id[r["project_id"]]["roots"].append(rp)
                    project_roots.append({"project_id": r["project_id"], "path": rp, "norm": _norm_cwd(rp)})
            rows = cur.execute(
                "SELECT id, title, name, cwd, source, tokens_used, is_pinned, project_id, updated_at, created_at, first_user_message, model, reasoning_effort, git_branch "
                "FROM threads WHERE archived = 0 ORDER BY updated_at DESC"
            ).fetchall()
            for r in rows:
                src = str(r["source"] or "")
                if "subagent" in src.lower() or src == "exec":
                    continue
                if r["is_pinned"] and r["id"] not in pinned_ids and r["id"] not in remote_unpins:
                    pinned_ids.append(r["id"])
                db_threads[r["id"]] = dict(r)
            conn.close()
        except Exception:
            pass

    project_roots.sort(key=lambda x: len(x["norm"]), reverse=True)
    return {
        "projects": projects,
        "projectRoots": project_roots,
        "dbThreads": db_threads,
        "pinnedIds": pinned_ids,
        "assignments": assignments,
    }


@app.get("/api/threads")
async def api_threads(request: Request):
    require_auth(request)
    search = (request.query_params.get("search") or "").strip().lower()
    return await _singleflight(f"threads_base:{search}", lambda: _api_threads(request))


async def _api_threads(request: Request):
    search = (request.query_params.get("search") or "").strip().lower()
    db_sig = _threads_db_sig()
    cached = _FAST_CACHE.get("threads_base")
    if cached and cached.get("sig") == db_sig and time.monotonic() - cached["ts"] < 2.0:
        base_payload = cached["val"]
    else:
        sidebar = await asyncio.to_thread(_read_codex_desktop_sidebar_state)
        projects = sidebar["projects"]
        proj_by_id = {p["id"]: p for p in projects}
        roots = sidebar["projectRoots"]
        db_threads = sidebar["dbThreads"]
        assignments = sidebar["assignments"]
        pinned_ids = sidebar["pinnedIds"]

        # Only call thread/list if SQLite had zero rows (otherwise SQLite + WAL is authoritative & ~100x faster!)
        rpc_by_id: Dict[str, Dict[str, Any]] = {}
        if not db_threads:
            res = await bridge.request("thread/list", {"limit": 200, "sortKey": "updated_at", "sortDirection": "desc", "sourceKinds": ["cli", "vscode", "appServer"]})
            for t in res.get("data", []):
                if t.get("id"):
                    rpc_by_id[t["id"]] = t

        def resolve_project_id(tid: str, cwd: str, db_row: Optional[Dict[str, Any]]) -> Optional[str]:
            if db_row and db_row.get("project_id") and db_row["project_id"] in proj_by_id:
                return db_row["project_id"]
            if tid in assignments and assignments[tid] in proj_by_id:
                return assignments[tid]
            tc = _norm_cwd(cwd)
            if tc:
                for rt in roots:
                    rn = rt["norm"]
                    if tc == rn or tc.startswith(rn + "\\"):
                        return rt["project_id"]
            return None

        pinned_set = set(pinned_ids)
        threads_slim: List[Dict[str, Any]] = []
        source_rows = db_threads if db_threads else rpc_by_id
        for tid, row in source_rows.items():
            cwd = str(row.get("cwd") or "").replace("\\\\?\\", "")
            raw_prev = row.get("first_user_message") or row.get("title") or row.get("preview") or row.get("name") or "Untitled"
            clean_prev = _clean_thread_preview(raw_prev)[:140]
            pid = resolve_project_id(tid, cwd, row if db_threads else None)
            src = row.get("source") or "vscode"
            threads_slim.append({
                "id": tid,
                "name": row.get("name"),
                "preview": clean_prev or row.get("name") or "Untitled",
                "cwd": cwd,
                "updatedAt": row.get("updated_at") or row.get("updatedAt") or 0,
                "createdAt": row.get("created_at") or row.get("createdAt") or 0,
                "source": src,
                "status": {"type": "active" if tid in watcher.active_threads else "idle"},
                "tokensUsed": row.get("tokens_used") or row.get("tokensUsed") or 0,
                "model": row.get("model"),
                "reasoningEffort": row.get("reasoning_effort") or row.get("reasoningEffort"),
                "projectId": pid,
                "projectName": proj_by_id[pid]["name"] if pid and pid in proj_by_id else None,
                "isPinned": tid in pinned_set,
                "forkedFromId": row.get("forkedFromId") or (src == "appServer"),
            })

        threads_slim.sort(key=lambda x: x["updatedAt"] or 0, reverse=True)
        workspaces: List[str] = []
        seen_ws = set()
        for p in projects:
            for rp in p.get("roots", []):
                if rp not in seen_ws:
                    seen_ws.add(rp)
                    workspaces.append(rp)
        for t in threads_slim:
            cwd = t.get("cwd")
            if cwd and cwd not in seen_ws:
                seen_ws.add(cwd)
                workspaces.append(cwd)

        base_payload = {
            "threads": threads_slim,
            "projects": projects,
            "pinnedIds": pinned_ids,
            "workspaces": workspaces,
        }
        _FAST_CACHE["threads_base"] = {"sig": db_sig, "val": base_payload, "ts": time.monotonic()}

    # Activity changes independently of SQLite and must not be frozen in the cache.
    base_payload = {**base_payload, "threads": [
        {**t, "status": {"type": "active" if t["id"] in watcher.active_threads else "idle"}}
        for t in base_payload["threads"]
    ]}
    if not search:
        return base_payload
    filtered = [
        t for t in base_payload["threads"]
        if search in f"{t.get('name') or ''} {t.get('preview') or ''} {t.get('cwd') or ''} {t.get('projectName') or ''}".lower()
    ]
    return {
        "threads": filtered,
        "projects": base_payload["projects"],
        "pinnedIds": base_payload["pinnedIds"],
        "workspaces": base_payload["workspaces"],
    }


@app.get("/api/capabilities")
async def api_capabilities(request: Request):
    require_auth(request)
    cwd = request.query_params.get("cwd") or None
    key = f"cap:{cwd or ''}"
    c = _FAST_CACHE.get(key)
    if c:
        if time.monotonic() - c["ts"] > 25.0:
            asyncio.create_task(_refresh_capabilities_cache(cwd))
        return c["val"]
    # Fallback to global cache immediately if present while cwd refreshes in background
    g = _FAST_CACHE.get("cap:")
    if g and cwd:
        asyncio.create_task(_refresh_capabilities_cache(cwd))
        return g["val"]
    return await _refresh_capabilities_cache(cwd)


@app.get("/api/files")
async def api_files(request: Request):
    require_auth(request)
    cwd = request.query_params.get("cwd") or str(Path.home())
    q = (request.query_params.get("q") or "").strip()
    if q:
        try:
            res = await bridge.request("fuzzyFileSearch", {"query": q, "roots": [cwd]}, timeout=8.0)
            files = res.get("files") or res.get("data") or []
            return {"files": files[:60], "cwd": cwd}
        except Exception:
            pass
    return await asyncio.to_thread(_list_files, cwd)


def _list_files(cwd: str):
    items: List[Dict[str, Any]] = []
    skip = {".git", "node_modules", "__pycache__", ".next", ".venv", "venv", "dist", "build"}
    try:
        base = Path(cwd)
        if base.exists() and base.is_dir():
            for entry in sorted(base.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
                if entry.name in skip:
                    continue
                items.append({
                    "name": entry.name,
                    "path": str(entry),
                    "isDir": entry.is_dir(),
                })
                if len(items) >= 80:
                    break
    except Exception:
        pass
    return {"files": items, "cwd": cwd}


@app.get("/api/file-content")
def api_file_content(request: Request):
    require_auth(request)
    p_str = request.query_params.get("path", "").strip()
    cwd = request.query_params.get("cwd", "").strip()
    if p_str.startswith("file:///"):
        p_str = urllib.parse.unquote(p_str[8:])
    p = Path(p_str)
    if (not p.is_absolute() or not p.exists()) and cwd:
        cand = Path(cwd.replace("\\\\?\\", "")) / p_str.lstrip("/\\")
        if cand.exists():
            p = cand
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {p_str}")
    if p.stat().st_size > 256_000:
        with p.open("r", encoding="utf-8", errors="replace") as f:
            content = f.read(64_000) + "\n\n...(truncated at 64 KB)..."
    else:
        content = p.read_text(encoding="utf-8", errors="replace")
    return {"path": str(p), "name": p.name, "content": content}


@app.post("/api/upload")
async def api_upload(request: Request):
    require_auth(request)
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid upload JSON")
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Upload must be a JSON object")
    return await asyncio.to_thread(_store_upload, body)


def _store_upload(body: Dict[str, Any]) -> Dict[str, Any]:
    filename = body.get("filename") or "upload.png"
    if not isinstance(filename, str):
        raise HTTPException(status_code=400, detail="Invalid filename")
    fname = filename.replace("\\", "/").rsplit("/", 1)[-1] or "upload.png"
    data_b64 = body.get("dataBase64") or ""
    if not isinstance(data_b64, str):
        raise HTTPException(status_code=400, detail="dataBase64 must be a string")
    if data_b64.startswith("data:"):
        header, sep, data_b64 = data_b64.partition(",")
        if not sep or not header.endswith(";base64"):
            raise HTTPException(status_code=400, detail="Expected a base64 data URL")
    try:
        raw = base64.b64decode(data_b64, validate=True)
    except (ValueError, binascii.Error):
        raise HTTPException(status_code=400, detail="Invalid base64 upload")
    if not raw:
        raise HTTPException(status_code=400, detail="Upload is empty")
    # Use the actual format, not a phone-supplied suffix (often HEIC or absent).
    try:
        from PIL import Image, ImageOps, UnidentifiedImageError
    except ImportError:
        raise HTTPException(status_code=415, detail="Image uploads require Pillow on the host")
    try:
        if Path(fname).suffix.lower() in (".heic", ".heif") or b"ftyphei" in raw[:32] or b"ftypmif1" in raw[:32]:
            try:
                import pillow_heif
                pillow_heif.register_heif_opener()
            except ImportError:
                pass
        with Image.open(io.BytesIO(raw)) as image:
            image_format = image.format
            image.verify()
        suffixes = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp", "GIF": ".gif"}
        ext = suffixes.get(image_format)
        if ext is None:
            with Image.open(io.BytesIO(raw)) as image:
                image = ImageOps.exif_transpose(image)
                image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
                converted = io.BytesIO()
                image.save(converted, format="PNG")
                raw = converted.getvalue()
            ext = ".png"
    except (OSError, ValueError, SyntaxError, UnidentifiedImageError, Image.DecompressionBombError):
        raise HTTPException(status_code=415, detail="Unsupported or invalid image; export as JPEG/PNG (HEIC requires pillow-heif on the host)")
    up_dir = APP_DIR / "uploads"
    up_dir.mkdir(parents=True, exist_ok=True)
    out_path = up_dir / f"{uuid.uuid4().hex[:12]}{ext}"
    out_path.write_bytes(raw)
    return {"ok": True, "path": str(out_path), "name": fname,
            "localImageUrl": "/api/local-image?" + urllib.parse.urlencode({"path": str(out_path)})}


@app.get("/api/threads/{thread_id}")
async def api_thread_read(thread_id: str, request: Request):
    require_auth(request)
    revision = _SYNC_REVISIONS.get(thread_id, 0)
    return await _singleflight(f"thread:{thread_id}:{revision}", lambda: _read_thread(thread_id))


async def _read_thread(thread_id: str):
    before_revision = _SYNC_REVISIONS.get(thread_id, 0)
    active_worker = worker_pool.get(thread_id)
    reader = active_worker or bridge
    res = await reader.request("thread/read", {"threadId": thread_id, "includeTurns": True})
    thread = res.get("thread", {})
    active = next((t.get('id') for t in reversed(thread.get('turns') or []) if t.get('status') == 'inProgress'), None)
    if active:
        watcher.current_turn[thread_id] = active
    if thread.get("path"):
        watcher.watch(thread_id, thread["path"])
        info = watcher.watched_threads.get(thread_id)
        if info:
            records = await watcher.read_records(thread_id, info)
            for record in records:
                await watcher._process_record(thread_id, record)
    thread = merge_turns(thread, watcher.live_turns.get(thread_id, []))
    records = await delivery_disk(delivery_store().pending, thread_id)
    thread, pending = attach_deliveries(thread, records)
    reverted = await delivery_disk(delivery_store().reverted_ids, thread_id)
    return {"thread": thread, "pendingMessages": pending, "revertedRequestIds": reverted,
            "syncRevision": before_revision, "syncEpoch": _SYNC_EPOCH}


@app.post("/api/threads/new")
async def api_thread_new(request: Request):
    require_auth(request)
    body = await request.json()
    cwd = body.get("cwd") or str(Path.home())
    model = body.get("model") or None
    approval_policy = body.get("approvalPolicy") or "never"
    params: Dict[str, Any] = {
        "cwd": cwd,
        "approvalPolicy": approval_policy,
        "sandbox": "danger-full-access" if approval_policy == "never" else "workspace-write",
        "sessionStartSource": "startup",
    }
    if model:
        params["model"] = model
    async with worker_pool.session(None, mark_persisted=False) as sess:
        res = await sess.worker.request("thread/start", params)
        thread = res.get("thread", {})
        if thread.get("id"):
            sess.rebind(thread["id"])
        if thread.get("path"):
            watcher.watch(thread["id"], thread["path"])
        return res


async def _ensure_writable_thread(
    worker: CodexAppServerBridge,
    thread_id: str,
    approval_policy: Optional[str] = None,
    model: Optional[str] = None,
) -> tuple[str, Optional[Dict[str, Any]]]:
    """Keep the exact chat identity; refuse conflicts instead of silently branching."""
    try:
        loaded = await worker.request("thread/loaded/list", {}, timeout=5.0)
        if thread_id in (loaded or {}).get("data", []):
            return thread_id, None
    except RuntimeError:
        pass
    params: Dict[str, Any] = {"threadId": thread_id}
    if approval_policy:
        params["approvalPolicy"] = approval_policy
        params["sandbox"] = "danger-full-access" if approval_policy == "never" else "workspace-write"
    if model:
        params["model"] = model
    try:
        resumed = await worker.request("thread/resume", params, timeout=30.0)
    except RuntimeError as exc:
        if "active writer" in str(exc).lower():
            raise HTTPException(status_code=409, detail="Desktop owns this chat. The prompt was not sent to a different chat. Use Desktop to continue or wait until its writer is released.") from exc
        if "no rollout found" in str(exc).lower():
            raise HTTPException(status_code=404, detail="This chat has not been saved by Desktop yet. Save/start it on Desktop before sending remotely.") from exc
        raise
    thread = resumed.get("thread", {})
    if thread.get("path"):
        watcher.watch(thread_id, thread["path"])
    return thread_id, None


async def _desktop_collaboration_modes() -> Dict[str, Any]:
    cached = _FAST_CACHE.get("desktop_collaboration_modes")
    if cached and time.monotonic() - cached["ts"] < 30:
        return cached["val"]

    async def load():
        try:
            result = await bridge.request("collaborationMode/list", {}, timeout=8.0)
        except (RuntimeError, TimeoutError) as exc:
            return {"supported": False, "modes": [], "detail": str(exc)}
        modes = []
        for mode in result.get("data", []):
            if isinstance(mode, dict) and mode.get("mode") in ("plan", "default") and not any(m["mode"] == mode["mode"] for m in modes):
                modes.append({"mode": mode["mode"], "name": mode.get("name") or mode["mode"].title(),
                              "model": mode.get("model"), "reasoningEffort": mode.get("reasoning_effort")})
        payload = {"supported": bool(modes), "modes": modes}
        _FAST_CACHE["desktop_collaboration_modes"] = {"val": payload, "ts": time.monotonic()}
        return payload

    return await _singleflight("desktop_collaboration_modes", load)


def _usage_total_tokens(thread_usage: Any) -> Optional[int]:
    if not isinstance(thread_usage, dict):
        return None
    total = 0
    found = False
    for group in thread_usage.get("groups") or []:
        if not isinstance(group, dict):
            continue
        value = group.get("totalTokens")
        if type(value) is int and value >= 0:
            total += value
            found = True
    return total if found else None


async def _read_thread_usage(thread_id: str) -> Optional[Dict[str, Any]]:
    try:
        result = await bridge.request("account/usage/read", {"threadId": thread_id}, timeout=8.0)
    except (RuntimeError, TimeoutError):
        result = None
    thread_usage = result.get("threadUsage") if isinstance(result, dict) else None
    if isinstance(thread_usage, dict):
        usage: Dict[str, Any] = {"threadUsage": thread_usage, "source": "account/usage/read"}
        total = _usage_total_tokens(thread_usage)
        if total is not None:
            usage["totalTokens"] = total
        return usage
    cached = bridge.token_usage.get(thread_id)
    if isinstance(cached, dict):
        return cached
    return None


@app.get("/api/desktop-controls")
async def api_desktop_controls(request: Request):
    require_auth(request)
    return {"collaboration": await _desktop_collaboration_modes(),
            "permissionRequests": {"method": "item/permissions/requestApproval", "scopes": ["turn", "session"],
                                   "grants": "exact-request-or-empty"}}


@app.get("/api/desktop-controls/search")
async def api_desktop_search(request: Request):
    require_auth(request)
    term = (request.query_params.get("q") or "").strip()
    if not term or len(term) > 1000:
        raise HTTPException(status_code=400, detail="Enter a search query of 1–1000 characters")
    params = {"searchTerm": term, "limit": 30, "archived": request.query_params.get("archived") == "true"}
    cursor = request.query_params.get("cursor")
    if cursor:
        params["cursor"] = cursor
    # No silent title-only fallback: thread/search returns transcript snippets.
    try:
        return await bridge.request("thread/search", params, timeout=15.0)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=f"Conversation search is unavailable: {exc}")


@app.get("/api/threads/{thread_id}/desktop-context")
async def api_desktop_context(thread_id: str, request: Request):
    require_auth(request)
    result = await bridge.request("thread/read", {"threadId": thread_id, "includeTurns": True}, timeout=12.0)
    thread = result.get("thread") or {}
    active = next((t.get("id") for t in reversed(thread.get("turns") or []) if t.get("status") == "inProgress"), None)
    observed = await _read_thread_usage(thread_id)
    return {"threadId": thread_id, "activeTurnId": active, "status": thread.get("status"),
            "canAcceptDirectInput": thread.get("canAcceptDirectInput"), "model": thread.get("model"),
            "reasoningEffort": thread.get("reasoningEffort"), "cwd": thread.get("cwd"),
            "usage": observed, "usageAvailable": observed is not None}


@app.post("/api/threads/{thread_id}/send")
async def api_thread_send(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail='Message must be a JSON object')
    request_id = body.get('clientRequestId') or str(uuid.uuid4())
    if not isinstance(request_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', request_id):
        raise HTTPException(status_code=400, detail='Invalid clientRequestId')
    store = delivery_store()
    try:
        prior = await delivery_disk(store.begin, thread_id, request_id, body)
    except DeliveryConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if prior:
        return {**prior, 'syncRevision': _SYNC_REVISIONS.get(thread_id, 0), 'syncEpoch': _SYNC_EPOCH}
    try:
        response = await _send_thread_input(thread_id, body)
        response['threadId'] = thread_id
        response['clientRequestId'] = request_id
        response['turnId'] = response.get('turnId') or (response.get('turn') or {}).get('id')
        response['item'] = {'id': 'remote-' + request_id, 'type': 'userMessage', 'clientRequestId': request_id,
                            'content': ([{'type': 'text', 'text': body['text'].strip()}] if body.get('text') else []) + (body.get('attachments') or [])}
        response['syncRevision'] = invalidate_thread(thread_id)
        response['syncEpoch'] = _SYNC_EPOCH
        await delivery_disk(store.finish, thread_id, request_id, 'accepted', response)
        await bridge.broadcast({'type': 'message_accepted', **response})
        await bridge.broadcast({'type': 'thread_changed', 'threadId': thread_id})
        return response
    except HTTPException as exc:
        await delivery_disk(store.finish, thread_id, request_id, 'failed' if exc.status_code < 500 else 'uncertain')
        raise
    except (TimeoutError, asyncio.CancelledError, ConnectionError):
        await delivery_disk(store.finish, thread_id, request_id, 'uncertain')
        raise
    except RuntimeError:
        await delivery_disk(store.finish, thread_id, request_id, 'failed')
        raise
    except Exception:
        await delivery_disk(store.finish, thread_id, request_id, 'uncertain')
        raise


async def _send_via_desktop(thread_id, body):
    """Use the existing Desktop tools context when launched from a Codex chat."""
    pipe = os.environ.get('CODEX_APP_TOOLS_PIPE_PATH')
    caller_id = os.environ.get('CODEX_THREAD_ID')
    if not pipe or not caller_id or body.get('attachments') or body.get('steerOnly') or body.get('planMode') is True or body.get('collaborationMode') == 'plan':
        return None
    node = shutil.which('node')
    if not node:
        return None
    caller = await bridge.request('thread/read', {'threadId': caller_id, 'includeTurns': True}, timeout=10)
    turns = (caller.get('thread') or {}).get('turns') or []
    turn_id = next((t.get('id') for t in reversed(turns) if t.get('status') == 'inProgress'), None)
    if not turn_id and turns:
        turn_id = turns[-1].get('id')
    if not turn_id:
        return None
    target = await bridge.request('thread/read', {'threadId': thread_id, 'includeTurns': True}, timeout=10)
    baseline = [i.get('id') for turn in (target.get('thread') or {}).get('turns', []) for i in turn.get('items', []) if i.get('type') == 'userMessage']
    arguments = {'threadId': thread_id, 'prompt': body['text']}
    if body.get('model'):
        arguments['model'] = body['model']
    if body.get('effort'):
        arguments['thinking'] = body['effort']
    request = {'jsonrpc': '2.0', 'id': uuid.uuid4().hex, 'method': 'tools/call',
               'params': {'arguments': arguments, 'callerSource': 'codex', 'callId': uuid.uuid4().hex,
                          'namespace': 'codex_app', 'threadId': caller_id, 'turnId': turn_id,
                          'tool': 'send_message_to_thread', 'hostId': 'local'}}
    process = await asyncio.create_subprocess_exec(node, str(APP_DIR / 'scripts' / 'desktop_tools.cjs'),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    output, _ = await process.communicate(json.dumps(request).encode())
    value = json.loads(output)
    if value.get('uncertain'):
        raise TimeoutError('Desktop delivery was not acknowledged; refresh before retrying')
    if value.get('error'):
        raise HTTPException(status_code=409, detail='Desktop declined the remote prompt. It was not redirected to another chat.')
    result = value.get('result') or {}
    if result.get('isError'):
        raise HTTPException(status_code=409, detail='Desktop could not send this prompt to the selected chat.')
    if not result:
        raise TimeoutError('Desktop returned no delivery acknowledgement')
    return {'mode': 'desktop', 'deliveryTarget': 'desktop', 'baselineIds': baseline}


async def _send_thread_input(thread_id: str, body: Dict[str, Any]):
    text = (body.get("text") or "").strip()
    attachments = body.get("attachments") or []
    if not isinstance(attachments, list) or any(not isinstance(att, dict) for att in attachments):
        raise HTTPException(status_code=400, detail="attachments must be a list of objects")
    if "planMode" in body and type(body["planMode"]) is not bool:
        raise HTTPException(status_code=400, detail="planMode must be boolean")
    collaboration_mode = body.get("collaborationMode")
    if collaboration_mode is None and "planMode" in body:
        collaboration_mode = "plan" if body["planMode"] else "default"
    if collaboration_mode is not None and collaboration_mode not in ("plan", "default"):
        raise HTTPException(status_code=400, detail="Choose a discovered plan or default collaboration mode")
    if not text and not attachments:
        raise HTTPException(status_code=400, detail="Message text cannot be empty")
    model = body.get("model") or None
    effort = body.get("effort") or None
    approval_policy = body.get("approvalPolicy") or "never"
    steer_turn_id = body.get("activeTurnId") or None

    user_input: List[Dict[str, Any]] = []
    if text:
        user_input.append({"type": "text", "text": text, "text_elements": []})
    for att in attachments:
        atype = att.get("type")
        if atype == "localImage" and att.get("path"):
            user_input.append({"type": "localImage", "path": att["path"]})
        elif atype == "skill" and att.get("name") and att.get("path"):
            user_input.append({"type": "skill", "name": att["name"], "path": att["path"]})
        elif atype == "mention" and att.get("name") and att.get("path"):
            user_input.append({"type": "mention", "name": att["name"], "path": att["path"]})
        else:
            raise HTTPException(status_code=400, detail="Unsupported or incomplete attachment")

    direct = await _send_via_desktop(thread_id, body)
    if direct is not None:
        return direct

    if body.get("steerOnly") is True:
        # Do not resume/fork/start when a user explicitly targets a running agent.
        # An app-server owned by another client may refuse; surface that refusal.
        if not isinstance(steer_turn_id, str) or steer_turn_id in ("pending", "desktop-live", "review-live", ""):
            raise HTTPException(status_code=400, detail="A real active turn ID is required to steer")
        try:
            target_bridge = worker_pool.get(thread_id) or bridge
            result = await target_bridge.request("turn/steer", {
                "threadId": thread_id, "expectedTurnId": steer_turn_id, "input": user_input,
            }, timeout=20.0)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=f"Could not steer this active turn: {exc}")
        return {"mode": "steer", **result}

    mode_settings = None
    if collaboration_mode is not None:
        discovered = await _desktop_collaboration_modes()
        preset = next((m for m in discovered["modes"] if m["mode"] == collaboration_mode), None)
        if preset is None:
            # Older servers may not advertise collaboration modes. Ordinary sends
            # still work, but a requested Plan mode must never become a prompt hack.
            if collaboration_mode == "plan" or "collaborationMode" in body:
                raise HTTPException(status_code=409, detail=discovered.get("detail") or "Collaboration mode is unavailable")
        else:
            mode_model = model or preset.get("model")
            if not mode_model:
                config = await bridge.request("config/read", {}, timeout=8.0)
                mode_model = (config.get("config") or {}).get("model")
            if not isinstance(mode_model, str) or not mode_model:
                raise HTTPException(status_code=409, detail="Select a model before changing collaboration mode")
            mode_settings = {"mode": collaboration_mode, "settings": {
                "model": mode_model, "reasoning_effort": effort or preset.get("reasoningEffort"),
                "developer_instructions": None,
            }}

    async with worker_pool.session(thread_id, mark_persisted=True) as sess:
        active_tid, forked_thread = await _ensure_writable_thread(sess.worker, thread_id, approval_policy, model)
        if active_tid != thread_id:
            sess.rebind(active_tid)
        if forked_thread:
            steer_turn_id = None

        if steer_turn_id and steer_turn_id not in ("pending", "desktop-live", "review-live"):
            try:
                steer_res = await sess.worker.request(
                    "turn/steer",
                    {"threadId": active_tid, "expectedTurnId": steer_turn_id, "input": user_input},
                    timeout=20.0,
                )
                return {"mode": "steer", **steer_res}
            except RuntimeError as exc:
                raise HTTPException(status_code=409, detail=f'The active turn could not accept the prompt: {exc}') from exc

        turn_params: Dict[str, Any] = {
            "threadId": active_tid,
            "input": user_input,
            "approvalPolicy": approval_policy,
            # A loaded Desktop thread can keep its previous sandbox. Specify the
            # requested mode at turn start so approval UI changes have real effect.
            "sandboxPolicy": ({"type": "dangerFullAccess"} if approval_policy == "never" else
                              {"type": "workspaceWrite", "networkAccess": False}),
        }
        if model:
            turn_params["model"] = model
        if effort:
            turn_params["effort"] = effort
        if mode_settings:
            turn_params["collaborationMode"] = mode_settings
        turn_res = await sess.worker.request("turn/start", turn_params, timeout=30.0)
        turn_id = (turn_res.get("turn") or {}).get("id") or turn_res.get("turnId")
        sess.mark_turn_started(turn_id)
        resp: Dict[str, Any] = {"mode": "forked_start" if forked_thread else "start", **turn_res}
        if forked_thread:
            resp["forkedThread"] = forked_thread
            resp["originalThreadId"] = thread_id
        return resp


@app.post("/api/threads/{thread_id}/fork")
async def api_thread_fork(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json() if request.headers.get("content-length", "0") != "0" else {}
    params: Dict[str, Any] = {"threadId": thread_id}
    if body.get("approvalPolicy"):
        params["approvalPolicy"] = body["approvalPolicy"]
    async with worker_pool.session(None, mark_persisted=True) as sess:
        res = await sess.worker.request("thread/fork", params, timeout=20.0)
        th = res.get("thread", {})
        if th.get("id"):
            sess.rebind(th["id"])
        if th.get("path"):
            watcher.watch(th["id"], th["path"])
        return res


@app.post("/api/threads/{thread_id}/rename")
async def api_thread_rename(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    name = (body.get("name") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name required")
    res = await bridge.request("thread/name/set", {"threadId": thread_id, "name": name}, timeout=10.0)
    _FAST_CACHE.pop("threads_base", None)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True, "result": res}


@app.post("/api/threads/{thread_id}/archive")
async def api_thread_archive(thread_id: str, request: Request):
    require_auth(request)
    await worker_pool.release_thread(thread_id)
    res = await bridge.request("thread/archive", {"threadId": thread_id}, timeout=10.0)
    _FAST_CACHE.pop("threads_base", None)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True, "result": res}


@app.post("/api/threads/{thread_id}/delete")
async def api_thread_delete(thread_id: str, request: Request):
    require_auth(request)
    await worker_pool.release_thread(thread_id)
    res = await bridge.request("thread/delete", {"threadId": thread_id}, timeout=15.0)
    _FAST_CACHE.pop("threads_base", None)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True, "result": res}


@app.post("/api/threads/{thread_id}/pin")
async def api_thread_pin(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json() if request.headers.get("content-length", "0") != "0" else {}
    sidebar = await asyncio.to_thread(_read_codex_desktop_sidebar_state)
    currently_pinned = thread_id in sidebar["pinnedIds"]
    target_pinned = body.get("pinned") if "pinned" in body else (not currently_pinned)
    pins = list(AUTH_STATE.get("pinnedIds") or [])
    unpins = list(AUTH_STATE.get("unpinnedIds") or [])
    if target_pinned:
        if thread_id in unpins:
            unpins.remove(thread_id)
        if thread_id not in pins:
            pins.insert(0, thread_id)
    else:
        if thread_id in pins:
            pins.remove(thread_id)
        if thread_id not in unpins:
            unpins.append(thread_id)
    AUTH_STATE["pinnedIds"] = pins
    AUTH_STATE["unpinnedIds"] = unpins
    CONFIG_STATE_FILE.write_text(json.dumps(AUTH_STATE, indent=2), encoding="utf-8")
    _FAST_CACHE.pop("threads_base", None)
    updated = await asyncio.to_thread(_read_codex_desktop_sidebar_state)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True, "pinned": target_pinned, "pinnedIds": updated["pinnedIds"]}


@app.post("/api/threads/{thread_id}/open-app")
async def api_thread_open_app(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json() if request.headers.get("content-length", "0") != "0" else {}
    cwd = str(body.get("cwd") or "").strip()
    if not cwd:
        db_row = (await asyncio.to_thread(_read_codex_desktop_sidebar_state))["dbThreads"].get(thread_id, {})
        cwd = str(db_row.get("cwd") or "").strip()
    if not cwd or not Path(cwd).exists():
        raise HTTPException(status_code=404, detail="Workspace path not found")
    target = Path(cwd)
    launched = "explorer"
    for cmd in ("code", "cursor", "antigravity"):
        exe = shutil.which(cmd)
        if exe:
            subprocess.Popen([exe, str(target)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            launched = cmd
            break
    else:
        os.startfile(str(target))
    return {"ok": True, "launched": launched, "cwd": str(target)}


@app.post("/api/projects")
async def api_project_create(request: Request):
    require_auth(request)
    body = await request.json()
    name = str(body.get("name") or "").strip()
    roots = [str(r).strip() for r in (body.get("roots") or []) if str(r).strip()]
    if not name and roots:
        name = Path(roots[0]).name or roots[0]
    if not name:
        raise HTTPException(status_code=400, detail="Project name required")
    db_path = CODEX_HOME / "state_5.sqlite"
    if not db_path.exists():
        raise HTTPException(status_code=404, detail="Codex SQLite database not found")
    import uuid
    pid = str(uuid.uuid4())
    now_ms = int(time.time() * 1000)
    conn = sqlite3.connect(str(db_path), timeout=3.0)
    try:
        cur = conn.cursor()
        max_pos = cur.execute("SELECT COALESCE(MAX(position), -1) FROM projects").fetchone()[0]
        cur.execute(
            "INSERT INTO projects (id, name, metadata, position, created_at_ms, updated_at_ms) VALUES (?, ?, '{}', ?, ?, ?)",
            (pid, name, int(max_pos) + 1, now_ms, now_ms),
        )
        for idx, rp in enumerate(roots):
            cur.execute("INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)", (pid, idx, rp))
        conn.commit()
    finally:
        conn.close()
    _FAST_CACHE.pop("threads_base", None)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True, "id": pid, "name": name, "roots": roots}


@app.post("/api/projects/{project_id}")
async def api_project_update(project_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    name = str(body.get("name") or "").strip()
    roots = [str(r).strip() for r in (body.get("roots") or []) if str(r).strip()]
    if not name:
        raise HTTPException(status_code=400, detail="Project name required")
    db_path = CODEX_HOME / "state_5.sqlite"
    if not db_path.exists():
        raise HTTPException(status_code=404, detail="Codex SQLite database not found")
    now_ms = int(time.time() * 1000)
    conn = sqlite3.connect(str(db_path), timeout=3.0)
    try:
        cur = conn.cursor()
        row = cur.execute("SELECT id FROM projects WHERE id = ?", (project_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Project not found")
        cur.execute("UPDATE projects SET name = ?, updated_at_ms = ? WHERE id = ?", (name, now_ms, project_id))
        cur.execute("DELETE FROM project_roots WHERE project_id = ?", (project_id,))
        for idx, rp in enumerate(roots):
            cur.execute("INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)", (project_id, idx, rp))
        conn.commit()
    finally:
        conn.close()
    _FAST_CACHE.pop("threads_base", None)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True, "id": project_id, "name": name, "roots": roots}


@app.post("/api/projects/{project_id}/delete")
async def api_project_delete(project_id: str, request: Request):
    require_auth(request)
    db_path = CODEX_HOME / "state_5.sqlite"
    if not db_path.exists():
        raise HTTPException(status_code=404, detail="Codex SQLite database not found")
    conn = sqlite3.connect(str(db_path), timeout=3.0)
    try:
        cur = conn.cursor()
        cur.execute("UPDATE threads SET project_id = NULL WHERE project_id = ?", (project_id,))
        cur.execute("DELETE FROM project_roots WHERE project_id = ?", (project_id,))
        cur.execute("DELETE FROM projects WHERE id = ?", (project_id,))
        conn.commit()
    finally:
        conn.close()
    _FAST_CACHE.pop("threads_base", None)
    await bridge.broadcast({"type": "threads_changed"})
    return {"ok": True}


@app.get("/api/threads/{thread_id}/status")
async def api_thread_status(thread_id: str, request: Request):
    require_auth(request)
    tr = await bridge.request("thread/read", {"threadId": thread_id, "includeTurns": False}, timeout=10.0)
    th = tr.get("thread", {})
    db_row = (await asyncio.to_thread(_read_codex_desktop_sidebar_state))["dbThreads"].get(thread_id, {})
    rate_limits = None
    try:
        rate_limits = await bridge.request("account/rateLimits/read", {}, timeout=5.0)
    except Exception:
        pass
    cfg = {}
    try:
        cfg_res = await bridge.request("config/read", {}, timeout=5.0)
        cfg = cfg_res.get("config", {})
    except Exception:
        pass
    observed_usage = await _read_thread_usage(thread_id)
    observed_total = observed_usage.get("totalTokens") if isinstance(observed_usage, dict) else None
    return {
        "threadId": thread_id,
        "name": th.get("name") or db_row.get("name"),
        "cwd": th.get("cwd") or db_row.get("cwd"),
        "model": th.get("model") or db_row.get("model") or cfg.get("model"),
        "effort": cfg.get("model_reasoning_effort"),
        "tokensUsed": observed_total if type(observed_total) is int else (db_row.get("tokens_used") or 0),
        "rateLimits": rate_limits,
        "proxy": await asyncio.to_thread(check_proxy_health),
    }


@app.post("/api/threads/{thread_id}/revert")
async def api_thread_revert(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    before_turn_id = body.get("beforeTurnId")
    if not before_turn_id:
        raise HTTPException(status_code=400, detail="beforeTurnId required")
    async with worker_pool.session(thread_id, mark_persisted=True) as sess:
        res = await sess.worker.request("thread/revert", {"threadId": thread_id, "beforeTurnId": before_turn_id}, timeout=20.0)
        reverted_thread = res.get('thread')
        if not isinstance(reverted_thread, dict):
            fresh = await sess.worker.request("thread/read", {"threadId": thread_id, "includeTurns": True}, timeout=20.0)
            reverted_thread = fresh.get('thread') or {}
        await delivery_disk(delivery_store().retire_after_revert, thread_id, reverted_thread.get('turns') or [])
        watcher.live_turns.pop(thread_id, None)
        watcher.current_turn.pop(thread_id, None)
        invalidate_thread(thread_id)
        await bridge.broadcast({"type": "thread_changed", "threadId": thread_id})
        return {"ok": True, "result": res}


@app.post("/api/threads/{thread_id}/review")
async def api_thread_review(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json() if request.headers.get("content-length", "0") != "0" else {}
    target = body.get("target") or {"type": "uncommittedChanges"}
    async with worker_pool.session(thread_id, mark_persisted=True) as sess:
        active_tid, forked_thread = await _ensure_writable_thread(sess.worker, thread_id)
        if active_tid != thread_id:
            sess.rebind(active_tid)
        res = await sess.worker.request("review/start", {"threadId": active_tid, "target": target, "delivery": "inline"}, timeout=30.0)
        turn_id = (res.get("turn") or {}).get("id")
        sess.mark_turn_started(turn_id)
        return {"ok": True, "result": res, "forkedThread": forked_thread}


def _count_diff_lines(diff_text: str) -> tuple[int, int]:
    adds = 0
    dels = 0
    for ln in (diff_text or "").splitlines():
        if ln.startswith("+++") or ln.startswith("---") or ln.startswith("@@") or ln.startswith("diff ") or ln.startswith("index "):
            continue
        if ln.startswith("+"):
            adds += 1
        elif ln.startswith("-"):
            dels += 1
    return adds, dels


def _run_git(cwd: str, args: List[str], timeout_s: float = 5.0) -> tuple[int, str]:
    try:
        r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=timeout_s, encoding="utf-8", errors="replace")
        return r.returncode, r.stdout
    except Exception as e:
        return 1, str(e)


def _split_git_diff_by_file(diff_text: str) -> Dict[str, str]:
    out: Dict[str, str] = {}
    if not diff_text:
        return out
    cur_file = None
    buf: List[str] = []
    for ln in diff_text.splitlines():
        if ln.startswith("diff --git "):
            if cur_file is not None:
                out[cur_file] = "\n".join(buf)
            buf = [ln]
            m = re.match(r'^diff --git "?a/(.*?)"? "?b/(.*?)"?$', ln)
            cur_file = m.group(2) if m else None
        else:
            if cur_file is not None:
                buf.append(ln)
    if cur_file is not None:
        out[cur_file] = "\n".join(buf)
    return out


def _compute_git_changes_sync(cwd: str, full: bool) -> Dict[str, Any]:
    if not cwd or not os.path.isdir(cwd):
        return {"isGitRepo": False, "branch": None, "files": [], "totalAdd": 0, "totalDel": 0}
    rc, _ = _run_git(cwd, ["rev-parse", "--is-inside-work-tree"])
    if rc != 0:
        return {"isGitRepo": False, "branch": None, "files": [], "totalAdd": 0, "totalDel": 0}

    _, branch = _run_git(cwd, ["branch", "--show-current"])
    branch = branch.strip() or "HEAD"
    _, status_out = _run_git(cwd, ["status", "--porcelain=v1", "-uall"])

    ctx_lines = "99999" if full else "4"
    _, all_unstaged = _run_git(cwd, ["diff", "--no-color", f"-U{ctx_lines}"])
    _, all_staged = _run_git(cwd, ["diff", "--cached", "--no-color", f"-U{ctx_lines}"])
    u_map = _split_git_diff_by_file(all_unstaged)
    s_map = _split_git_diff_by_file(all_staged)

    files_map: Dict[str, Dict[str, Any]] = {}
    for line in status_out.splitlines():
        if len(line) < 4:
            continue
        xy = line[:2]
        rel = line[3:].strip()
        if " -> " in rel:
            rel = rel.split(" -> ", 1)[1].strip()
        rel_norm = rel.strip('"').replace("\\", "/")
        abs_path = os.path.normpath(os.path.join(cwd, rel_norm))
        info = {
            "relPath": rel_norm,
            "path": abs_path,
            "xy": xy,
            "staged": xy[0] not in (" ", "?"),
            "unstaged": xy[1] != " ",
            "untracked": xy == "??",
            "add": 0,
            "del": 0,
            "diff": "",
        }
        if info["untracked"]:
            p = Path(abs_path)
            if p.exists() and p.is_file() and p.stat().st_size <= 250000:
                try:
                    lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
                    preview = "\n".join(f"+{ln}" for ln in lines[:400])
                    info["diff"] = f"@@ -0,0 +1,{len(lines)} @@\n{preview}"
                    info["add"] = len(lines)
                except Exception:
                    pass
        else:
            combined = "\n".join([x for x in (s_map.get(rel_norm, ""), u_map.get(rel_norm, "")) if x])
            info["diff"] = combined
            a, d = _count_diff_lines(combined)
            info["add"] = a
            info["del"] = d
        files_map[rel_norm] = info

    files = sorted(files_map.values(), key=lambda x: x["relPath"])
    return {
        "isGitRepo": True,
        "cwd": cwd,
        "branch": branch,
        "files": files,
        "totalAdd": sum(f["add"] for f in files),
        "totalDel": sum(f["del"] for f in files),
    }


@app.get("/api/threads/{thread_id}/changes")
async def api_thread_changes(thread_id: str, request: Request):
    require_auth(request)
    full = request.query_params.get("full") == "1"
    # Fast SQLite cwd lookup avoids thread/read RPC roundtrip
    cwd = ""
    cached_threads = (_FAST_CACHE.get("threads_base") or {}).get("val", {}).get("threads", [])
    for t in cached_threads:
        if t.get("id") == thread_id and t.get("cwd"):
            cwd = t["cwd"]
            break
    if not cwd:
        tr = await bridge.request("thread/read", {"threadId": thread_id, "includeTurns": False}, timeout=5.0)
        cwd = str(tr.get("thread", {}).get("cwd") or "").replace("\\\\?\\", "").strip()
    return await asyncio.to_thread(_compute_git_changes_sync, cwd, full)


@app.post("/api/threads/{thread_id}/git-action")
async def api_thread_git_action(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    action = body.get("action")
    rel_path = (body.get("relPath") or "").replace("\\", "/").lstrip("/")
    tr = await bridge.request("thread/read", {"threadId": thread_id, "includeTurns": False}, timeout=8.0)
    cwd = str(tr.get("thread", {}).get("cwd") or "").replace("\\\\?\\", "").strip()
    if not cwd or not os.path.isdir(cwd):
        raise HTTPException(status_code=400, detail="Invalid workspace")

    if rel_path:
        target = (Path(cwd) / rel_path).resolve()
        if Path(cwd).resolve() not in target.parents and target != Path(cwd).resolve():
            raise HTTPException(status_code=403, detail="Path escapes workspace")

    if action == "stage" and rel_path:
        rc, out = await asyncio.to_thread(_run_git, cwd, ["add", "--", rel_path])
    elif action == "unstage" and rel_path:
        rc, out = await asyncio.to_thread(_run_git, cwd, ["reset", "HEAD", "--", rel_path])
    elif action == "revert" and rel_path:
        await asyncio.to_thread(_run_git, cwd, ["reset", "HEAD", "--", rel_path])
        rc, out = await asyncio.to_thread(_run_git, cwd, ["checkout", "--", rel_path])
    elif action == "stageAll":
        rc, out = await asyncio.to_thread(_run_git, cwd, ["add", "-A"])
    elif action == "unstageAll":
        rc, out = await asyncio.to_thread(_run_git, cwd, ["reset"])
    elif action == "commit":
        msg = (body.get("message") or "Update via Codex Remote").strip()
        rc, out = await asyncio.to_thread(_run_git, cwd, ["commit", "-m", msg])
    else:
        raise HTTPException(status_code=400, detail="Unknown git action")
    return {"ok": rc == 0, "output": out}


def _read_subagent_rows(thread_id: str):
    db_path = CODEX_HOME / "state_5.sqlite"
    rows: List[Dict[str, Any]] = []
    if db_path.exists():
        try:
            conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=2.0)
            conn.row_factory = sqlite3.Row
            cur = conn.cursor()
            sql_rows = cur.execute(
                "SELECT id, title, name, cwd, source, tokens_used, created_at, updated_at, created_at_ms, updated_at_ms, model, reasoning_effort "
                "FROM threads WHERE archived = 0 AND source LIKE ? ORDER BY updated_at DESC",
                (f"%{thread_id}%",),
            ).fetchall()
            for r in sql_rows:
                if r["id"] == thread_id:
                    continue
                src = {}
                try:
                    src = json.loads(r["source"] or "{}").get("subagent", {}).get("thread_spawn", {})
                except Exception:
                    pass
                if src.get("parent_thread_id") != thread_id:
                    continue
                c_ms = r["created_at_ms"] or ((r["created_at"] or 0) * 1000)
                u_ms = r["updated_at_ms"] or ((r["updated_at"] or 0) * 1000)
                rows.append({
                    "id": r["id"],
                    "agentPath": src.get("agent_path") or "/root/subagent",
                    "nickname": src.get("agent_nickname"),
                    "role": src.get("agent_role"),
                    "model": r["model"],
                    "effort": r["reasoning_effort"],
                    "tokensUsed": r["tokens_used"] or 0,
                    "createdAt": r["created_at"] or 0,
                    "updatedAt": r["updated_at"] or 0,
                    "createdAtMs": c_ms,
                    "updatedAtMs": u_ms,
                    "durationMs": max(0, u_ms - c_ms),
                    "live": r["id"] in watcher.active_threads,
                })
            conn.close()
        except Exception:
            pass
    return {"subagents": rows}


@app.get("/api/threads/{thread_id}/subagents")
async def api_thread_subagents(thread_id: str, request: Request):
    require_auth(request)
    try:
        result = await bridge.request("thread/list", {"parentThreadId": thread_id, "limit": 100,
                                      "sourceKinds": ["subAgentThreadSpawn"], "sortKey": "updated_at"}, timeout=10.0)
    except RuntimeError as exc:
        # Compatibility for older protocol versions. This fallback only reads.
        rows = await asyncio.to_thread(_read_subagent_rows, thread_id)
        return {**rows, "source": "local-index", "detail": str(exc), "nextCursor": None}
    rows = []
    for thread in result.get("data", []):
        source = thread.get("source") or {}
        spawn = (source.get("subagent") or {}).get("thread_spawn") or {} if isinstance(source, dict) else {}
        status = thread.get("status") or {}
        rows.append({"id": thread.get("id"), "agentPath": spawn.get("agent_path") or "/root/subagent",
                     "nickname": thread.get("agentNickname") or spawn.get("agent_nickname"),
                     "role": thread.get("agentRole") or spawn.get("agent_role"), "model": thread.get("model"),
                     "effort": thread.get("reasoningEffort"), "status": status,
                     "canAcceptDirectInput": thread.get("canAcceptDirectInput"),
                     "live": status.get("type") == "active", "createdAt": thread.get("createdAt"),
                     "updatedAt": thread.get("updatedAt")})
    return {"subagents": rows, "source": "app-server", "nextCursor": result.get("nextCursor")}


@app.get("/api/settings")
async def api_settings_get(request: Request):
    require_auth(request)
    c = _FAST_CACHE.get("settings")
    if c:
        age = time.monotonic() - c["ts"]
        if age > 20.0:
            asyncio.create_task(_refresh_settings_cache())
        return c["val"]
    return await _refresh_settings_cache()


@app.post("/api/settings")
async def api_settings_post(request: Request):
    require_auth(request)
    body = await request.json()
    kind = body.get("type")
    if kind == "config":
        res = await bridge.request("config/value/write", {
            "keyPath": body["keyPath"],
            "value": body["value"],
            "mergeStrategy": "upsert",
        }, timeout=10.0)
        _FAST_CACHE.pop("models", None)
        asyncio.create_task(_refresh_settings_cache())
        await bridge.broadcast({"type": "settings_changed"})
        return {"ok": True, "result": res}
    if kind == "feature":
        res = await bridge.request("experimentalFeature/enablement/set", {
            "enablement": {body["name"]: bool(body["enabled"])}
        }, timeout=10.0)
        asyncio.create_task(_refresh_settings_cache())
        await bridge.broadcast({"type": "settings_changed"})
        return {"ok": True, "result": res}
    if kind == "skill":
        params = {"enabled": bool(body["enabled"])}
        if body.get("path"):
            params["path"] = body["path"]
        elif body.get("name"):
            params["name"] = body["name"]
        res = await bridge.request("skills/config/write", params, timeout=10.0)
        _FAST_CACHE.pop("cap:", None)
        asyncio.create_task(_refresh_settings_cache())
        await bridge.broadcast({"type": "settings_changed"})
        return {"ok": True, "result": res}
    if kind == "reloadMcp":
        res = await bridge.request("config/mcpServer/reload", {}, timeout=15.0)
        _FAST_CACHE.pop("cap:", None)
        asyncio.create_task(_refresh_settings_cache())
        await bridge.broadcast({"type": "settings_changed"})
        return {"ok": True, "result": res}
    if kind == "unarchive":
        res = await bridge.request("thread/unarchive", {"threadId": body["threadId"]}, timeout=10.0)
        _FAST_CACHE.pop("threads_base", None)
        asyncio.create_task(_refresh_settings_cache())
        await bridge.broadcast({"type": "threads_changed"})
        return {"ok": True, "result": res}
    raise HTTPException(status_code=400, detail="Unsupported settings update")


@app.get("/api/threads/{thread_id}/goal")
async def api_thread_goal_get(thread_id: str, request: Request):
    require_auth(request)
    res = await bridge.request("thread/goal/get", {"threadId": thread_id}, timeout=10.0)
    return res


@app.post("/api/threads/{thread_id}/goal")
async def api_thread_goal_set(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    objective = (body.get("objective") or "").strip()
    if not objective or body.get("clear"):
        res = await bridge.request("thread/goal/clear", {"threadId": thread_id}, timeout=10.0)
        return {"ok": True, "cleared": True, "result": res}
    res = await bridge.request("thread/goal/set", {"threadId": thread_id, "objective": objective, "origin": "user", "status": "active"}, timeout=10.0)
    return {"ok": True, "result": res}


@app.post("/api/threads/{thread_id}/shell")
async def api_thread_shell(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    cmd = (body.get("command") or "").strip()
    if not cmd:
        raise HTTPException(status_code=400, detail="Command required")
    async with worker_pool.session(thread_id, mark_persisted=True) as sess:
        active_tid, forked_thread = await _ensure_writable_thread(sess.worker, thread_id)
        if active_tid != thread_id:
            sess.rebind(active_tid)
        res = await sess.worker.request("thread/shellCommand", {"threadId": active_tid, "command": cmd, "timeoutMs": 60000}, timeout=65.0)
        return {"ok": True, "result": res, "forkedThread": forked_thread}


@app.post("/api/threads/{thread_id}/interrupt")
async def api_thread_interrupt(thread_id: str, request: Request):
    require_auth(request)
    body = await request.json()
    turn_id = body.get("turnId")
    if turn_id in ("pending", "desktop-live", "review-live", ""):
        turn_id = None
    target_bridge = worker_pool.get(thread_id) or bridge
    if not turn_id and target_bridge is not bridge:
        active_turns = worker_pool._active_turns.get(target_bridge.worker_id) or set()
        turn_id = next((t for t in active_turns if not t.startswith("compact:")), None)
    if not turn_id:
        tr = await target_bridge.request("thread/read", {"threadId": thread_id, "includeTurns": True})
        turns = tr.get("thread", {}).get("turns", [])
        for t in reversed(turns):
            if t.get("status") == "inProgress":
                turn_id = t.get("id")
                break
    if not turn_id:
        return {"ok": False, "detail": "No active turn to interrupt"}
    try:
        res = await target_bridge.request("turn/interrupt", {"threadId": thread_id, "turnId": turn_id})
        return {"ok": True, "result": res}
    except RuntimeError as e:
        if target_bridge is not bridge and "no active turn" in str(e).lower():
            worker_pool._active_turns.get(target_bridge.worker_id, set()).clear()
            worker_pool._maybe_schedule_release(target_bridge)
        raise


@app.post("/api/threads/{thread_id}/compact")
async def api_thread_compact(thread_id: str, request: Request):
    require_auth(request)
    async with worker_pool.session(thread_id, mark_persisted=True) as sess:
        before_seq = sess.compact_seq()
        active_tid, forked_thread = await _ensure_writable_thread(sess.worker, thread_id)
        if active_tid != thread_id:
            sess.rebind(active_tid)
        res = await sess.worker.request("thread/compact/start", {"threadId": active_tid}, timeout=30.0)
        sess.mark_compacting(active_tid, before_seq)
        return {"ok": True, "result": res, "forkedThread": forked_thread}


@app.post("/api/threads/{thread_id}/release")
async def api_thread_release(thread_id: str, request: Request):
    require_auth(request)
    released = await worker_pool.release_thread(thread_id)
    return {"ok": True, "released": released}


@app.post("/api/approvals/{request_id}")
async def api_approval_respond(request_id: str, request: Request):
    require_auth(request)
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid response JSON")
    await bridge.respond_approval(request_id, body)
    return {"ok": True}


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    host = websocket.client.host if websocket.client else None
    token = websocket.query_params.get("token") or websocket.cookies.get("codex_remote_token")
    if not (is_authorized(token) or is_localhost_request(host)):
        await websocket.close(code=4401)
        return
    await websocket.accept()
    bridge.add_client(websocket)
    try:
        bridge._enqueue(websocket, json.dumps({
            "type": "hello",
            "appServerOnline": bool(bridge.initialized and bridge.proc and bridge.proc.returncode is None),
            "pendingApprovals": list(bridge.pending_approvals.values()),
            "activeThreads": dict(watcher.active_threads),
            "syncRevision": dict(_SYNC_REVISIONS), "syncEpoch": _SYNC_EPOCH,
        }))
        while True:
            msg = await websocket.receive_text()
            try:
                data = json.loads(msg)
                if data.get("type") == "watch" and data.get("threadId"):
                    tr = await _read_thread(data['threadId'])
                    p = tr.get("thread", {}).get("path")
                    if p:
                        watcher.watch(data["threadId"], p)
                elif data.get("type") == "ping":
                    bridge._enqueue(websocket, json.dumps({"type": "pong"}))
            except Exception:
                pass
    except WebSocketDisconnect:
        pass
    finally:
        bridge.remove_client(websocket)


@app.get("/api/local-image")
def api_local_image(request: Request):
    require_auth(request)
    raw = request.query_params.get("path", "").strip()
    if raw.startswith("file:///"):
        raw = urllib.parse.unquote(raw[8:])
    p = Path(raw)
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail="Image not found")
    if p.suffix.lower() not in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"):
        raise HTTPException(status_code=403, detail="Unsupported image extension")
    return FileResponse(str(p))


@app.get("/api/qr")
def api_qr(request: Request):
    require_auth(request)
    text = request.query_params.get("text") or f"http://{get_lan_ip()}:{DEFAULT_PORT}/?pair={make_session_token(AUTH_STATE['pin'])}"
    qr = qrcode.QRCode(border=2, box_size=10)
    qr.add_data(text)
    qr.make(fit=True)
    matrix = qr.get_matrix()
    n = len(matrix)
    rects = []
    for r, row in enumerate(matrix):
        for c, val in enumerate(row):
            if val:
                rects.append(f'<rect x="{c}" y="{r}" width="1" height="1"/>')
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {n} {n}" shape-rendering="crispEdges"><rect width="{n}" height="{n}" fill="#ffffff"/><g fill="#0b0d13">{"".join(rects)}</g></svg>'
    return Response(content=svg, media_type="image/svg+xml")


@app.get("/")
async def root():
    native_index = APP_DIR / "mobile" / "dist-web" / "index.html"
    if native_index.is_file():
        return FileResponse(
            str(native_index),
            headers={"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"},
        )
    return Response(
        content=("Codex Remote host is running. Export the shared React Native web client with "
                 "npm run export:web in mobile/, or connect using the React Native app."),
        media_type="text/plain",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/manifest.json")
async def manifest():
    native_manifest = APP_DIR / "mobile" / "dist-web" / "manifest.json"
    if native_manifest.is_file():
        return FileResponse(str(native_manifest))
    raise HTTPException(status_code=404, detail="The native web export is not installed")


@app.get('/{web_path:path}')
async def native_web(web_path: str):
    directory = (APP_DIR / 'mobile' / 'dist-web').resolve()
    target = (directory / web_path).resolve()
    if not target.is_relative_to(directory) or web_path.startswith(('api/', 'ws', 'static/')):
        raise HTTPException(status_code=404, detail='Not found')
    if target.is_file():
        return FileResponse(str(target))
    # Expo Router client routes must survive reload/deep links. Missing assets remain 404.
    if not Path(web_path).suffix and (directory / 'index.html').is_file():
        return FileResponse(str(directory / 'index.html'), headers={'Cache-Control': 'no-store'})
    raise HTTPException(status_code=404, detail='Not found')


if __name__ == "__main__":
    if "--tunnel" in sys.argv:
        os.environ["CODEX_REMOTE_TUNNEL"] = "1"
    port = DEFAULT_PORT
    print(f"============================================================")
    print(f"  CODEX REMOTE CONTROL SERVER")
    print(f"  Local URL : http://127.0.0.1:{port}")
    print(f"  Wi-Fi URL : http://{get_lan_ip()}:{port}")
    print(f"  Phone PIN : {AUTH_STATE['pin']}")
    print(f"============================================================")
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="warning")
