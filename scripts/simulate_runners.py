#!/usr/bin/env python
"""本地虚拟选手实时仿真脚本（V1.8-SIM-RUNNERS）。

仅使用 Python 标准库，复用现有选手端 HTTP 接口，在指定赛事上分批拉起虚拟选手：
加入 → 起跑 → 分段延时 → 停表回执 → 上传测试图 → 随机触发 confirm / appeal，
让管理员在网页端与手机端实时看到数据持续跳动。

安全护栏（严格档）：
- 必须显式传入 --base-url、--event-id、--join-code；
- --base-url 仅允许指向本机回环地址（127.0.0.1 / localhost / ::1），非本机地址拒绝运行；
- 赛事名称必须包含「测试」，否则拒绝运行；确需对非测试赛事运行时显式传入
  --allow-any-event 覆盖名称校验；
- 默认仅使用内置占位 JPEG，可用 --image 覆盖为外部图片。

运行示例（隔离测试环境）：
    python scripts/simulate_runners.py \
        --base-url http://127.0.0.1:18517 \
        --event-id 1 \
        --join-code ABC123 \
        --runners 6 --duration 20 --waves 2 --race-min 2 --race-max 4
"""

from __future__ import annotations

import argparse
import base64
import ipaddress
import json
import random
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_RUNNERS = 30
DEFAULT_DURATION_SECONDS = 180.0
DEFAULT_WAVES = 3
DEFAULT_RACE_MIN_SECONDS = 40.0
DEFAULT_RACE_MAX_SECONDS = 80.0
DEFAULT_HTTP_TIMEOUT_SECONDS = 20.0
HTTP_RETRIES = 3
RESULT_POLL_INTERVAL_SECONDS = 0.5
RESULT_TIMEOUT_SECONDS = 120.0
APPEAL_PROBABILITY = 0.5
EVENT_NAME_KEYWORD = "测试"
APPEAL_REASON = "仿真测试：测试图片 OCR 未识别，申请人工复核"
REPO_ROOT = Path(__file__).resolve().parents[1]

#: 16x16 纯白基线 JPEG（631 字节），仅作占位测试图，不依赖外部文件或第三方库。
PLACEHOLDER_JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD2aiiigD//2Q=="

_LOG_LOCK = threading.Lock()


class GuardrailError(ValueError):
    """安全护栏或参数校验未通过，主流程应以非零状态码退出。"""


class SimulationError(RuntimeError):
    """仿真运行期间的接口或网络错误。"""


class ApiCallError(SimulationError):
    """服务端返回 4xx 等不可重试的接口错误。"""

    def __init__(self, status: int, code: str | None, message: str, path: str) -> None:
        self.status = status
        self.code = code
        self.message = message
        self.path = path
        detail = f"{status} {code}: {message}" if code else f"{status}: {message}"
        super().__init__(f"{path} 返回 {detail}")


@dataclass(frozen=True)
class Wave:
    index: int
    offset_seconds: float
    count: int


@dataclass(frozen=True)
class SimulationConfig:
    base_url: str
    event_id: int
    join_code: str
    runners: int
    duration: float
    waves: int
    race_min: float
    race_max: float
    allow_any_event: bool
    image_bytes: bytes
    seed: int | None = None


@dataclass
class RunnerOutcome:
    index: int
    run_id: int | None = None
    bib: str | None = None
    outcome: str | None = None
    action: str | None = None
    error: str | None = None
    finished: bool = False


def utc_now_ms() -> int:
    return int(time.time() * 1000)


def log(message: str) -> None:
    stamp = time.strftime("%H:%M:%S")
    with _LOG_LOCK:
        print(f"[{stamp}] {message}", flush=True)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="本地虚拟选手实时仿真脚本（仅允许指向本机隔离测试环境）"
    )
    parser.add_argument("--base-url", required=True, help="本机后端地址，如 http://127.0.0.1:18517")
    parser.add_argument("--event-id", required=True, type=int, help="目标赛事 ID")
    parser.add_argument("--join-code", required=True, help="目标赛事 6 位加入码")
    parser.add_argument(
        "--runners",
        type=int,
        default=DEFAULT_RUNNERS,
        help=f"虚拟选手总数，默认 {DEFAULT_RUNNERS}",
    )
    parser.add_argument(
        "--duration",
        type=float,
        default=DEFAULT_DURATION_SECONDS,
        help=f"分批出发的总时间窗口（秒），默认 {DEFAULT_DURATION_SECONDS:g}",
    )
    parser.add_argument(
        "--waves",
        type=int,
        default=None,
        help=(
            f"出发波次数，默认 {DEFAULT_WAVES}（均分时间窗口与选手；"
            f"未显式指定且人数少于 {DEFAULT_WAVES} 时自动收缩为 --runners）"
        ),
    )
    parser.add_argument(
        "--race-min",
        type=float,
        default=DEFAULT_RACE_MIN_SECONDS,
        help=f"单个选手起跑到冲线的最短秒数，默认 {DEFAULT_RACE_MIN_SECONDS:g}",
    )
    parser.add_argument(
        "--race-max",
        type=float,
        default=DEFAULT_RACE_MAX_SECONDS,
        help=f"单个选手起跑到冲线的最长秒数，默认 {DEFAULT_RACE_MAX_SECONDS:g}",
    )
    parser.add_argument("--image", help="覆盖内置占位 JPEG 的外部图片路径")
    parser.add_argument(
        "--allow-any-event",
        action="store_true",
        help="显式跳过赛事名称必须包含「测试」的校验",
    )
    parser.add_argument("--seed", type=int, help="随机种子（可选，便于复现）")
    return parser.parse_args(argv)


def validate_base_url(base_url: str) -> str:
    """只接受本机回环地址的 http/https 根地址，返回去掉末尾斜杠的规范化地址。"""

    raw = (base_url or "").strip()
    if not raw:
        raise GuardrailError("必须显式传入 --base-url")
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https"):
        raise GuardrailError(f"--base-url 仅支持 http/https：{raw!r}")
    if parsed.username or parsed.password:
        raise GuardrailError("--base-url 不允许携带用户名或密码")
    if parsed.query or parsed.fragment:
        raise GuardrailError("--base-url 不允许携带查询参数或锚点")
    if parsed.path not in ("", "/"):
        raise GuardrailError("--base-url 必须是服务根地址，不允许附带路径")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise GuardrailError(f"--base-url 缺少主机名：{raw!r}")
    is_local = host == "localhost"
    if not is_local:
        try:
            is_local = ipaddress.ip_address(host).is_loopback
        except ValueError:
            is_local = False
    if not is_local:
        raise GuardrailError(f"仅允许指向本机 127.0.0.1 / localhost，拒绝非本机地址：{host!r}")
    try:
        _ = parsed.port
    except ValueError as exc:
        raise GuardrailError(f"--base-url 端口无效：{raw!r}") from exc
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, "", "", ""))


def validate_event_name(name: str, allow_any_event: bool) -> None:
    if allow_any_event:
        return
    if EVENT_NAME_KEYWORD not in (name or ""):
        raise GuardrailError(
            f"赛事名称 {name!r} 不包含「{EVENT_NAME_KEYWORD}」，拒绝运行；"
            "如确需对非测试赛事运行，请显式传入 --allow-any-event"
        )


def validate_options(args: argparse.Namespace) -> None:
    validate_base_url(args.base_url)
    if args.event_id < 1:
        raise GuardrailError("--event-id 必须是正整数")
    if not (args.join_code or "").strip():
        raise GuardrailError("必须显式传入 --join-code")
    if args.runners < 1:
        raise GuardrailError("--runners 必须 >= 1")
    if args.duration <= 0:
        raise GuardrailError("--duration 必须 > 0")
    if args.waves is None:
        args.waves = min(DEFAULT_WAVES, args.runners)
    if args.waves < 1:
        raise GuardrailError("--waves 必须 >= 1")
    if args.waves > args.runners:
        raise GuardrailError("--waves 不能大于 --runners")
    if args.race_min <= 0:
        raise GuardrailError("--race-min 必须 > 0")
    if args.race_max < args.race_min:
        raise GuardrailError("--race-max 不能小于 --race-min")


def placeholder_jpeg_bytes() -> bytes:
    return base64.b64decode(PLACEHOLDER_JPEG_BASE64)


def load_image_bytes(image_path: str | None) -> bytes:
    if not image_path:
        return placeholder_jpeg_bytes()
    path = Path(image_path).resolve()
    if not path.is_relative_to(REPO_ROOT):
        raise GuardrailError(f"--image 路径必须位于仓库目录内：{image_path}")
    if not path.is_file():
        raise GuardrailError(f"--image 文件不存在：{image_path}")
    data = path.read_bytes()
    if not data:
        raise GuardrailError(f"--image 文件为空：{image_path}")
    return data


def plan_waves(runners: int, waves: int, duration: float) -> list[Wave]:
    """把 runners 尽量均分到 waves 个波次，波次起点均匀分布在 duration 秒内。"""

    if runners < 1 or waves < 1 or waves > runners or duration <= 0:
        raise ValueError("invalid wave plan arguments")
    base, remainder = divmod(runners, waves)
    planned: list[Wave] = []
    for index in range(waves):
        count = base + (1 if index < remainder else 0)
        offset = round(duration * index / waves, 3)
        planned.append(Wave(index=index, offset_seconds=offset, count=count))
    return planned


def split_offsets_ms(race_ms: int, control_count: int) -> list[int]:
    """返回每个控制点相对起跑的毫秒偏移，均匀分布在 (0, race_ms) 内。"""

    if control_count < 1:
        raise ValueError("control_count must be >= 1")
    return [round(race_ms * seq / (control_count + 1)) for seq in range(1, control_count + 1)]


def choose_action(outcome: str | None, rng: random.Random) -> str:
    """按结果随机选择 confirm / appeal；仅 INVALID 可申诉，其余直接确认。"""

    if outcome == "INVALID" and rng.random() < APPEAL_PROBABILITY:
        return "appeal"
    return "confirm"


def encode_multipart(
    fields: dict[str, str], files: dict[str, tuple[str, bytes, str]]
) -> tuple[bytes, str]:
    boundary = f"----simrunner{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for name, value in fields.items():
        chunks.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
                f"{value}\r\n"
            ).encode("utf-8")
        )
    for name, (filename, data, content_type) in files.items():
        chunks.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
                f"Content-Type: {content_type}\r\n\r\n"
            ).encode("utf-8")
        )
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


class HttpClient:
    """仅使用标准库的并发 HTTP 客户端，禁用系统代理并做有限次幂等重试。"""

    def __init__(self, base_url: str, *, timeout: float = DEFAULT_HTTP_TIMEOUT_SECONDS) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any | None = None,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        url = f"{self.base_url}{path}"
        request_headers = {"Accept": "application/json", **(headers or {})}
        data = body
        if json_body is not None:
            data = json.dumps(json_body, ensure_ascii=False).encode("utf-8")
            request_headers["Content-Type"] = "application/json"

        for attempt in range(1, HTTP_RETRIES + 1):
            request = urllib.request.Request(url, data=data, headers=request_headers, method=method)
            try:
                with self._opener.open(request, timeout=self.timeout) as response:
                    raw = response.read()
                    if not raw:
                        return {}
                    try:
                        return json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise SimulationError(f"{method} {path} 响应不是合法 JSON") from exc
            except urllib.error.HTTPError as exc:
                raw = exc.read()
                code: str | None = None
                message = exc.reason if isinstance(exc.reason, str) else str(exc.reason)
                try:
                    payload = json.loads(raw.decode("utf-8"))
                    if isinstance(payload, dict):
                        code = payload.get("code")
                        message = payload.get("message") or message
                except (UnicodeDecodeError, json.JSONDecodeError):
                    pass
                if exc.code >= 500 and attempt < HTTP_RETRIES:
                    time.sleep(0.4 * attempt)
                    continue
                raise ApiCallError(exc.code, code, str(message), f"{method} {path}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                if attempt < HTTP_RETRIES:
                    time.sleep(0.4 * attempt)
                    continue
                raise SimulationError(f"{method} {path} 请求失败：{exc}") from exc
        raise SimulationError(f"{method} {path} 重试耗尽")


def _sleep_until(monotonic_target: float) -> None:
    remaining = monotonic_target - time.monotonic()
    if remaining > 0:
        time.sleep(remaining)


def _wait_for_result(
    client: HttpClient,
    run_id: int,
    headers: dict[str, str],
    *,
    timeout: float = RESULT_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while True:
        result = client.request("GET", f"/api/v1/runs/{run_id}/result", headers=headers)
        if isinstance(result, dict) and result.get("outcome") is not None:
            return result
        if time.monotonic() >= deadline:
            phase = result.get("phase") if isinstance(result, dict) else None
            upload_state = result.get("upload_state") if isinstance(result, dict) else None
            raise SimulationError(
                f"等待核验结果超时（run_id={run_id}，phase={phase}，upload_state={upload_state}）"
            )
        time.sleep(RESULT_POLL_INTERVAL_SECONDS)


def run_runner(
    *,
    index: int,
    config: SimulationConfig,
    client: HttpClient,
    control_count: int,
    rng: random.Random,
) -> RunnerOutcome:
    """执行一名虚拟选手的完整生命周期，任何异常都收敛为该选手的失败结果。"""

    outcome = RunnerOutcome(index=index)
    label = f"选手{index:02d}"
    try:
        joined = client.request(
            "POST",
            f"/api/v1/events/{config.event_id}/runs",
            json_body={
                "player_name": f"仿真选手{index:02d}",
                "device_id": f"sim-device-{uuid.uuid4().hex[:16]}",
                "join_request_id": f"sim-join-{uuid.uuid4().hex}",
            },
        )
        run_id = int(joined["run_id"])
        outcome.run_id = run_id
        outcome.bib = joined.get("bib")
        token = str(joined["run_token"])
        n = int(joined.get("n") or control_count)
        headers = {"Authorization": f"Bearer {token}"}
        log(f"{label} 加入成功 run={run_id} bib={outcome.bib} n={n}")

        started_at_device = utc_now_ms()
        boot_id = f"sim-{uuid.uuid4().hex[:12]}"
        started_elapsed_ms = 1_000_000
        start_snapshot = {
            "started_at_device": started_at_device,
            "started_boot_id": boot_id,
            "started_elapsed_ms": started_elapsed_ms,
        }
        client.request(
            "POST", f"/api/v1/runs/{run_id}/start", json_body=start_snapshot, headers=headers
        )

        race_seconds = rng.uniform(config.race_min, config.race_max)
        race_ms = max(100, round(race_seconds * 1000))
        start_monotonic = time.monotonic()
        offsets = split_offsets_ms(race_ms, n)
        attempts: list[dict[str, Any]] = []
        for seq, offset_ms in enumerate(offsets, start=1):
            _sleep_until(start_monotonic + offset_ms / 1000.0)
            attempts.append(
                {
                    "client_attempt_id": f"sim-{run_id}-{seq}",
                    "seq": seq,
                    "attempt_seq": seq,
                    "captured_at_device": started_at_device + offset_ms,
                    "captured_elapsed_ms": started_elapsed_ms + offset_ms,
                }
            )
        log(f"{label} run={run_id} 起跑，目标用时 {race_ms / 1000:.1f}s，共 {n} 个控制点")

        _sleep_until(start_monotonic + race_ms / 1000.0)
        finish_snapshot = {
            "finished_at_device": started_at_device + race_ms,
            "finished_boot_id": boot_id,
            "finished_elapsed_ms": started_elapsed_ms + race_ms,
        }
        client.request(
            "POST",
            f"/api/v1/runs/{run_id}/finish-intent",
            json_body={
                "type": "FINISHED",
                **start_snapshot,
                **finish_snapshot,
                "expected_attempt_ids": [attempt["client_attempt_id"] for attempt in attempts],
            },
            headers=headers,
        )
        outcome.finished = True
        log(f"{label} run={run_id} 已提交停表回执")

        for attempt in attempts:
            body, content_type = encode_multipart(
                fields={
                    "seq": str(attempt["seq"]),
                    "attempt_seq": str(attempt["attempt_seq"]),
                    "captured_at_device": str(attempt["captured_at_device"]),
                    "captured_boot_id": boot_id,
                    "captured_elapsed_ms": str(attempt["captured_elapsed_ms"]),
                },
                files={"photo": ("test.jpg", config.image_bytes, "image/jpeg")},
            )
            client.request(
                "PUT",
                f"/api/v1/runs/{run_id}/attempts/{attempt['client_attempt_id']}",
                body=body,
                headers={**headers, "Content-Type": content_type},
            )
            time.sleep(rng.uniform(0.1, 0.3))
        log(f"{label} run={run_id} 已上传 {n} 张测试图，等待核验")

        result = _wait_for_result(client, run_id, headers)
        outcome.outcome = result.get("outcome")
        action = choose_action(outcome.outcome, rng)
        if action == "appeal":
            client.request(
                "POST",
                f"/api/v1/runs/{run_id}/appeal",
                json_body={"reason": APPEAL_REASON},
                headers=headers,
            )
        else:
            client.request("POST", f"/api/v1/runs/{run_id}/confirm", headers=headers)
        outcome.action = action
        log(f"{label} run={run_id} 结果={outcome.outcome}，已触发 {action}")
    except Exception as exc:  # noqa: BLE001 - 单个选手失败不终止整场仿真
        outcome.error = str(exc)
        log(f"{label} 失败：{exc}")
    return outcome


def run_simulation(config: SimulationConfig) -> list[RunnerOutcome]:
    """校验赛事并分波拉起虚拟选手，等待全部线程结束后返回汇总结果。"""

    client = HttpClient(config.base_url)
    code = urllib.parse.quote(config.join_code.strip(), safe="")
    event = client.request("GET", f"/api/v1/events/by-code/{code}")
    if not isinstance(event, dict):
        raise SimulationError("赛事查询响应格式异常")
    event_name = str(event.get("name") or "")
    validate_event_name(event_name, config.allow_any_event)
    if int(event.get("event_id") or 0) != config.event_id:
        raise GuardrailError(
            f"加入码对应赛事 ID 为 {event.get('event_id')}，与 --event-id {config.event_id} 不一致"
        )
    if event.get("status") != "PUBLISHED":
        raise GuardrailError(f"赛事当前状态为 {event.get('status')}，仅 PUBLISHED 可运行仿真")
    control_count = int(event.get("control_count") or 0)
    if control_count < 1:
        raise GuardrailError("赛事没有可用的检查点，无法运行仿真")

    planned_waves = plan_waves(config.runners, config.waves, config.duration)
    log(
        f"目标赛事：{event_name}（id={config.event_id}，控制点={control_count}），"
        f"选手={config.runners}，波次={config.waves}，窗口={config.duration:g}s，"
        f"单选手用时={config.race_min:g}-{config.race_max:g}s"
    )
    log(
        "波次计划："
        + "；".join(
            f"第{w.index + 1}波 t={w.offset_seconds:g}s 出发 {w.count} 人" for w in planned_waves
        )
    )

    base_seed = config.seed if config.seed is not None else random.SystemRandom().randrange(2**32)
    outcomes: list[RunnerOutcome] = []
    outcomes_lock = threading.Lock()
    threads: list[threading.Thread] = []
    next_index = 1
    schedule_start = time.monotonic()

    def worker(runner_index: int, runner_seed: str) -> None:
        result = run_runner(
            index=runner_index,
            config=config,
            client=client,
            control_count=control_count,
            rng=random.Random(runner_seed),
        )
        with outcomes_lock:
            outcomes.append(result)

    for wave in planned_waves:
        _sleep_until(schedule_start + wave.offset_seconds)
        log(f"第{wave.index + 1}波出发：{wave.count} 人")
        for _ in range(wave.count):
            runner_index = next_index
            next_index += 1
            thread = threading.Thread(
                target=worker,
                args=(runner_index, f"{base_seed}:{runner_index}"),
                name=f"sim-runner-{runner_index}",
                daemon=True,
            )
            thread.start()
            threads.append(thread)

    for thread in threads:
        thread.join()

    outcomes.sort(key=lambda item: item.index)
    return outcomes


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        validate_options(args)
        base_url = validate_base_url(args.base_url)
        image_bytes = load_image_bytes(args.image)
    except GuardrailError as exc:
        print(f"拒绝运行：{exc}", file=sys.stderr)
        return 2

    config = SimulationConfig(
        base_url=base_url,
        event_id=args.event_id,
        join_code=args.join_code.strip(),
        runners=args.runners,
        duration=args.duration,
        waves=args.waves,
        race_min=args.race_min,
        race_max=args.race_max,
        allow_any_event=args.allow_any_event,
        image_bytes=image_bytes,
        seed=args.seed,
    )
    try:
        outcomes = run_simulation(config)
    except GuardrailError as exc:
        print(f"拒绝运行：{exc}", file=sys.stderr)
        return 2
    except SimulationError as exc:
        print(f"仿真中止：{exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("仿真被用户中断", file=sys.stderr)
        return 130

    failed = [item for item in outcomes if item.error]
    finished = sum(item.finished for item in outcomes)
    valid = sum(item.outcome == "VALID" for item in outcomes)
    confirmed = sum(1 for item in outcomes if item.action == "confirm")
    appealed = sum(1 for item in outcomes if item.action == "appeal")
    print(
        f"仿真结束：共 {len(outcomes)} 人，执行成功 {len(outcomes) - len(failed)} 人，"
        f"执行失败 {len(failed)} 人；冲线 {finished} 人，成绩有效 {valid} 人；"
        f"confirm {confirmed} 人，appeal {appealed} 人",
        flush=True,
    )
    for item in failed:
        print(f"  选手{item.index:02d} run={item.run_id} 失败：{item.error}", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
