#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""小印专用：Freefall 屏幕观察 + 受控点击/输入 MCP（stdio，3 个工具）。

设计约束（2026-12-16）：
- 观察：复用 Freefall 自带 Python 的 capture 模块（mss 抓一帧 + 缩到长边 max_edge + JPEG），
  按需单帧；不导入 freefall.mcp / freefall.server / freefall.capture.Capturer，不启动常驻
  抓屏线程，不读写 ~/.freefall/control-*.json，不发任何网络请求。
- 控制：只暴露 freefall_click / freefall_type 两个受控工具，复用 Freefall 的 Windows 输入
  后端（freefall.act.windows.WindowsBackend → SendInput）和坐标映射（freefall.act.mapping），
  不经过 Freefall 的 planner / safety gate（那套与本封装无关）。没有快捷键、回车、拖拽、滚动、
  任务规划。点击和输入都必须 confirm=true；都必须基于最近一次 freefall_observe 的截图坐标，
  先看再动；执行前检查画面自观察以来是否明显变化、输入前检查前台窗口是否还是观察时的那个，
  执行后重新截图并给出与操作前的画面差异，供模型确认。点/打完画面没变就如实说没变。
- stdout 纪律：只有 JSON-RPC（或 --self-test 的 JSON 摘要）能写 stdout，日志/异常只写 stderr。

启动方式（由本机插件/预设配置里的 mcp-freefall-observe 行调用）：
  "<Freefall 安装目录>\\brain\\python\\python.exe" -B -X utf8 <本文件>

自检（不进入 stdio 循环，抓一帧后打印不含 base64 的 JSON 摘要）：
  "<Freefall 安装目录>\\brain\\python\\python.exe" -B -X utf8 <本文件> --self-test
"""
from __future__ import annotations

import asyncio
import base64
import ctypes
import ctypes.wintypes as wintypes
import json
import sys
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from PIL import Image, ImageChops, ImageStat

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.server import Settings
from mcp.types import ImageContent, TextContent

from freefall.act.events import OSEvent
from freefall.act.mapping import Mapping
from freefall.capture.backends import make_backend
from freefall.capture.displays import list_displays, pick_display
from freefall.capture.gate import diff_score, encode_jpeg, thumbnail
from freefall.types import DisplayGeometry

MODE = "read-only"
CONTROL_MODE = "controlled-input"
BACKEND = "freefall.mss"
INPUT_BACKEND = "freefall.windows.SendInput"
MAX_EDGE_RANGE = (640, 1920)
JPEG_QUALITY_RANGE = (50, 90)
ERROR_HINT = "可能处于锁屏/黑屏或无可用显示器，请唤醒屏幕后重试"
CLICK_HINT = "可能鼠标没动或点没按下去；请店主自己看屏幕确认，别假定已点中"
TYPE_HINT = "可能没打进去或只打进去一部分；请店主自己看输入框确认，别假定已打完"
OBSERVE_FIRST = "先调 freefall_observe 看一帧，再按最近这帧截图的像素坐标来点/输入"
MAX_OBSERVATION_AGE_S = 180.0  # 最近一次观察超过 3 分钟就不让照着它点/输入
MAX_STALE_DIFF = 6.0  # 96x60 灰度缩略图平均绝对差，超过即视为“画面明显变了”
NEAR_RADIUS_PHYSICAL = 160  # 校验“目标附近变没变”的半径（物理像素，换算成截图坐标）
CLICK_SETTLE_S = 0.45  # 点击后等界面反应再截屏
TYPE_SETTLE_S = 0.6  # 打字后等输入框重绘再截屏（0.25s 实测有时还没画出来）
TYPE_CHUNK_CHARS = 80
MAX_TYPE_CHARS = 300
BUTTONS = ("left", "right", "middle")

_backend = None
_input_backend = None
_window_api = None
_last_observations: dict[int, "Observation"] = {}
_next_frame_id = 0


class ControlError(Exception):
    def __init__(self, message: str, *, hint: str | None = None, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.hint = hint
        self.extra = extra or {}


@dataclass
class Shot:
    meta: dict[str, Any]
    jpeg: bytes
    image: Any  # PIL.Image.Image
    display_index: int
    display: DisplayGeometry


@dataclass
class Observation:
    frame_id: int
    display_index: int
    display_id: int
    origin_x: float
    origin_y: float
    width_pt: float
    height_pt: float
    shot_w: int
    shot_h: int
    max_edge: int
    jpeg_quality: int
    monotonic_at: float
    thumb: Any  # PIL thumbnail (grayscale 96x60)
    foreground: dict[str, Any]
    pointer: tuple[int, int] | None = None


def _get_backend():
    """延迟创建并复用 MSSBackend（每次 grab 自建 mss 句柄，本身无状态）。"""
    global _backend
    if _backend is None:
        _backend = make_backend("mss")
    return _backend


def _get_input_backend():
    """延迟创建 Freefall 的 Windows 输入后端（SendInput，事件带 agent 标记）。"""
    global _input_backend
    if _input_backend is None:
        from freefall.act.windows import WindowsBackend

        _input_backend = WindowsBackend()
    return _input_backend


def _window_api_get():
    global _window_api
    if _window_api is None:
        u = ctypes.WinDLL("user32", use_last_error=True)
        u.GetForegroundWindow.restype = wintypes.HWND
        u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        u.GetWindowThreadProcessId.restype = wintypes.DWORD
        u.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        u.GetWindowTextLengthW.restype = ctypes.c_int
        u.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        u.GetWindowTextW.restype = ctypes.c_int
        _window_api = u
    return _window_api


def _foreground_window() -> dict[str, Any]:
    """当前前台窗口（用于“打字前还是不是观察时那个窗口”的检查与回包说明）。"""
    try:
        u = _window_api_get()
        hwnd = u.GetForegroundWindow()
        if not hwnd:
            return {"hwnd": 0, "pid": 0, "title": ""}
        h = int(hwnd)
        pid = wintypes.DWORD(0)
        u.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        n = max(0, min(int(u.GetWindowTextLengthW(hwnd)), 512))
        buf = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(hwnd, buf, n + 1)
        return {"hwnd": h, "pid": int(pid.value), "title": buf.value}
    except Exception:  # noqa: BLE001 - window info is diagnostics only
        return {"hwnd": 0, "pid": 0, "title": ""}


def _trim_fg(fg: dict[str, Any] | None) -> dict[str, Any]:
    fg = fg or {}
    return {"pid": fg.get("pid", 0), "title": fg.get("title", "")}


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, int(value)))


def _resolve_display(display: int) -> tuple[list[DisplayGeometry], int, DisplayGeometry]:
    displays = list_displays()
    if not displays:
        raise RuntimeError("no active display: the screen is asleep or locked, wake it and retry")
    index = int(display)
    if index < 0:
        index = 0
    if index > len(displays):
        index = len(displays)
    target = pick_display(index)
    picked = next((i + 1 for i, d in enumerate(displays) if d.display_id == target.display_id), 1)
    return displays, picked, target


def _capture_target(
    target: DisplayGeometry,
    picked: int,
    displays: list[DisplayGeometry],
    max_edge: int,
    jpeg_quality: int,
) -> Shot:
    max_edge = _clamp(max_edge, *MAX_EDGE_RANGE)
    jpeg_quality = _clamp(jpeg_quality, *JPEG_QUALITY_RANGE)

    backend = _get_backend()
    started = time.perf_counter()
    img = backend.grab(target, max_edge)
    grabbed = time.perf_counter()
    jpeg = encode_jpeg(img, jpeg_quality)
    encoded = time.perf_counter()

    meta: dict[str, Any] = {
        "ok": True,
        "mode": MODE,
        "backend": BACKEND,
        "captured_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "display": {
            "index": picked,
            "display_id": int(target.display_id),
            "is_main": bool(target.is_main),
            "origin": [int(target.x), int(target.y)],
            "native_size": [int(target.width_pt), int(target.height_pt)],
        },
        "displays": [
            {
                "index": i + 1,
                "display_id": int(d.display_id),
                "is_main": bool(d.is_main),
                "size": [int(d.width_pt), int(d.height_pt)],
            }
            for i, d in enumerate(displays)
        ],
        "image": {
            "width": img.width,
            "height": img.height,
            "jpeg_bytes": len(jpeg),
            "max_edge": max_edge,
            "jpeg_quality": jpeg_quality,
        },
        "timing_ms": {
            "grab": round((grabbed - started) * 1000, 1),
            "encode": round((encoded - grabbed) * 1000, 1),
        },
    }
    return Shot(meta=meta, jpeg=jpeg, image=img, display_index=picked, display=target)


def _take_shot(display: int, max_edge: int, jpeg_quality: int) -> Shot:
    displays, picked, target = _resolve_display(display)
    return _capture_target(target, picked, displays, max_edge, jpeg_quality)


def _remember(shot: Shot, pointer: tuple[int, int] | None = None, *, inherit_pointer: bool = False) -> Observation:
    """把这一帧记为“模型最近看到的那帧”，供后续 click/type 做坐标与新鲜度依据。"""
    global _next_frame_id
    _next_frame_id += 1
    shot.meta["frame_id"] = _next_frame_id
    key = int(shot.display.display_id)
    if inherit_pointer and pointer is None:
        previous = _last_observations.get(key)
        if previous is not None:
            pointer = previous.pointer
    fg = _foreground_window()
    shot.meta["foreground_window"] = _trim_fg(fg)
    obs = Observation(
        frame_id=_next_frame_id,
        display_index=int(shot.display_index),
        display_id=key,
        origin_x=float(shot.display.x),
        origin_y=float(shot.display.y),
        width_pt=float(shot.display.width_pt),
        height_pt=float(shot.display.height_pt),
        shot_w=int(shot.image.width),
        shot_h=int(shot.image.height),
        max_edge=int(shot.meta["image"]["max_edge"]),
        jpeg_quality=int(shot.meta["image"]["jpeg_quality"]),
        monotonic_at=time.monotonic(),
        thumb=thumbnail(shot.image),
        foreground=fg,
        pointer=pointer,
    )
    _last_observations[key] = obs
    return obs


def _observation_for(display: int) -> tuple[Observation, DisplayGeometry, int, list[DisplayGeometry]]:
    displays, index, target = _resolve_display(display)
    obs = _last_observations.get(int(target.display_id))
    if obs is None:
        raise ControlError(f"no freefall_observe frame for this display yet; {OBSERVE_FIRST}", hint=OBSERVE_FIRST)
    age = time.monotonic() - obs.monotonic_at
    if age > MAX_OBSERVATION_AGE_S:
        raise ControlError(
            f"the last freefall_observe frame is {age:.0f}s old (limit {int(MAX_OBSERVATION_AGE_S)}s); {OBSERVE_FIRST}",
            hint=OBSERVE_FIRST,
        )
    if (
        target.x,
        target.y,
        target.width_pt,
        target.height_pt,
    ) != (obs.origin_x, obs.origin_y, obs.width_pt, obs.height_pt):
        raise ControlError(f"the display geometry changed since the last observation; {OBSERVE_FIRST}", hint=OBSERVE_FIRST)
    return obs, target, index, displays


def _to_global(obs: Observation, x: int, y: int) -> tuple[float, float]:
    mapping = Mapping(
        obs.shot_w,
        obs.shot_h,
        obs.origin_x,
        obs.origin_y,
        obs.width_pt,
        obs.height_pt,
        obs.display_id,
    )
    return mapping.to_global(float(x), float(y))


def _region_diff(before: Image.Image, after: Image.Image, x: int, y: int, radius: int) -> float | None:
    box = (max(0, x - radius), max(0, y - radius), min(before.width, x + radius), min(before.height, y + radius))
    if box[2] <= box[0] or box[3] <= box[1]:
        return None
    diff = ImageChops.difference(before.crop(box), after.crop(box))
    mean = ImageStat.Stat(diff).mean
    return round(sum(mean) / len(mean), 2)


def _verification(
    before: Image.Image,
    after: Image.Image,
    point: tuple[int, int] | None,
    radius: int,
) -> dict[str, Any]:
    full = round(diff_score(thumbnail(before), thumbnail(after)), 2)
    near = _region_diff(before, after, point[0], point[1], radius) if point is not None else None
    # 96x60 缩略图的均值会把“只多了几个字”这种细小变化平均掉（实测 640 宽截图里
    # 打 4 个字只剩 0.01），所以 changed 用全分辨率下明显变化的像素数判断。
    diff = ImageChops.difference(before, after)
    r, g, b = diff.split()
    max_channel = ImageChops.lighter(ImageChops.lighter(r, g), b)
    mask = max_channel.point(lambda p: 255 if p > 12 else 0)
    changed_pixels = int(mask.histogram()[255])
    bbox = mask.getbbox()
    changed = changed_pixels >= 20
    return {
        "changed": bool(changed),
        "changed_pixels": changed_pixels,
        "changed_ratio": round(changed_pixels / max(1, before.width * before.height), 5),
        "changed_bbox": list(bbox) if bbox else None,
        "thumb_mean_diff": full,
        "near_target_diff": near,
        "note": "画面差异只是辅助信号，不代表点对了/字打上了；请以回传截图为准（字太小可再 observe max_edge=1920）。changed=false 也可能是很细小的变化，没有可见变化就如实告诉店主「操作了但画面没变」，别编成功。",
    }


def _near_radius(obs: Observation) -> int:
    return max(6, round(NEAR_RADIUS_PHYSICAL * obs.shot_w / max(obs.width_pt, 1.0)))


def _control_base(action: str) -> dict[str, Any]:
    return {
        "ok": False,
        "mode": CONTROL_MODE,
        "backend": INPUT_BACKEND,
        "action": action,
        "action_taken": False,
    }


def _check_click_args(button: str, count: int) -> None:
    if button not in BUTTONS:
        raise ControlError(f"unsupported button {button!r}; use left, right or middle")
    if count not in (1, 2):
        raise ControlError("count must be 1 or 2")


def _check_text(text: str) -> None:
    if not isinstance(text, str) or not text.strip():
        raise ControlError("text is empty; nothing to type")
    if len(text) > MAX_TYPE_CHARS:
        raise ControlError(f"text is too long ({len(text)} chars; limit {MAX_TYPE_CHARS})")
    for ch in text:
        if unicodedata.category(ch).startswith("C"):
            raise ControlError(
                "text contains a control character (newline, tab, ...); Enter, shortcuts and line breaks are not supported - type plain single-line text only"
            )


def _text_chunks(text: str) -> list[str]:
    return [text[i : i + TYPE_CHUNK_CHARS] for i in range(0, len(text), TYPE_CHUNK_CHARS)]


def _error_meta(exc: BaseException) -> dict[str, Any]:
    return {
        "ok": False,
        "mode": MODE,
        "backend": BACKEND,
        "error": str(exc) or exc.__class__.__name__,
        "hint": ERROR_HINT,
    }


def _control_health() -> dict[str, Any]:
    try:
        _get_input_backend()
        return {"available": True, "backend": INPUT_BACKEND}
    except Exception as exc:  # noqa: BLE001 - self-test must still print capture result
        return {"available": False, "backend": INPUT_BACKEND, "error": str(exc) or exc.__class__.__name__}


def _preview_click(display: int, x: int, y: int, button: str, count: int) -> dict[str, Any]:
    meta = _control_base("click")
    meta["needs_confirmation"] = False
    try:
        _check_click_args(button, count)
        obs, target, index, displays = _observation_for(display)
        if not (0 <= x < obs.shot_w and 0 <= y < obs.shot_h):
            raise ControlError(
                f"coordinates ({x},{y}) are outside the latest {obs.shot_w}x{obs.shot_h} screenshot; {OBSERVE_FIRST}",
                hint=OBSERVE_FIRST,
            )
        gx, gy = _to_global(obs, x, y)
        meta["preview"] = {
            "x": int(x),
            "y": int(y),
            "screen": [round(gx, 1), round(gy, 1)],
            "display": index,
            "display_id": obs.display_id,
            "button": button,
            "count": count,
            "based_on_observation": {"frame_id": obs.frame_id, "age_s": round(time.monotonic() - obs.monotonic_at, 1)},
            "foreground_window": _trim_fg(obs.foreground),
        }
    except ControlError as exc:
        meta.update(error=str(exc), hint=exc.hint or CLICK_HINT)
        meta.update(exc.extra)
        return meta
    except Exception as exc:  # noqa: BLE001
        meta.update(error=str(exc) or exc.__class__.__name__, hint=CLICK_HINT)
        return meta
    meta.update(
        needs_confirmation=True,
        error="confirmation required: nothing was clicked",
        hint="先向店主说清要点哪里，得到明确同意后再以 confirm=true 重新调用；这次没有点击",
    )
    return meta


def _run_click(display: int, x: int, y: int, button: str, count: int) -> tuple[dict[str, Any], Shot | None]:
    meta = _control_base("click")
    posted = 0
    try:
        _check_click_args(button, count)
        obs, target, index, displays = _observation_for(display)
        if not (0 <= x < obs.shot_w and 0 <= y < obs.shot_h):
            raise ControlError(
                f"coordinates ({x},{y}) are outside the latest {obs.shot_w}x{obs.shot_h} screenshot; {OBSERVE_FIRST}",
                hint=OBSERVE_FIRST,
            )
        gx, gy = _to_global(obs, x, y)
        before = _capture_target(target, index, displays, obs.max_edge, obs.jpeg_quality)
        if (before.image.width, before.image.height) != (obs.shot_w, obs.shot_h):
            raise ControlError(f"screen geometry changed since the last observation; {OBSERVE_FIRST}", hint=OBSERVE_FIRST)
        drift = diff_score(obs.thumb, thumbnail(before.image))
        if drift > MAX_STALE_DIFF:
            raise ControlError(
                f"screen changed after the last observation (diff={drift:.1f}); {OBSERVE_FIRST} before clicking",
                hint=OBSERVE_FIRST,
                extra={"screen_diff_since_observation": round(drift, 2)},
            )
        fg_before = _foreground_window()
        backend = _get_input_backend()
        meta.update(
            target={
                "x": int(x),
                "y": int(y),
                "button": button,
                "count": count,
                "screen": [round(gx, 1), round(gy, 1)],
                "display": index,
                "display_id": obs.display_id,
            },
            based_on_observation={
                "frame_id": obs.frame_id,
                "age_s": round(time.monotonic() - obs.monotonic_at, 1),
                "screen_diff_since_observation": round(drift, 2),
            },
            foreground_before=_trim_fg(fg_before),
        )
        try:
            backend.post(OSEvent("mouse_move", gx, gy))
            posted = 1
            time.sleep(0.03)
            for n in range(1, count + 1):
                backend.post(OSEvent("mouse_down", gx, gy, button=button, click_state=n))
                posted += 1
                backend.post(OSEvent("mouse_up", gx, gy, button=button, click_state=n))
                posted += 1
                if n < count:
                    time.sleep(0.06)
        except Exception as exc:  # noqa: BLE001
            meta.update(
                error=f"input injection failed after {posted} events: {exc}",
                events_posted=posted,
                action_taken=posted > 0,
                hint=CLICK_HINT,
            )
            return meta, None
        meta.update(events_posted=posted, action_taken=True)
        time.sleep(CLICK_SETTLE_S)
        try:
            after = _capture_target(target, index, displays, obs.max_edge, obs.jpeg_quality)
        except Exception as exc:  # noqa: BLE001
            meta.update(
                error=f"the click was sent but the after-action screenshot failed: {exc}",
                hint="点击可能已经发生，但无法确认；请让店主看屏幕",
            )
            return meta, None
        meta.update(
            ok=True,
            action_taken=True,
            verification=_verification(before.image, after.image, (int(x), int(y)), _near_radius(obs)),
            foreground_after=_trim_fg(_foreground_window()),
            captured_at=after.meta.get("captured_at"),
            image=after.meta.get("image"),
        )
        return meta, after
    except ControlError as exc:
        meta.update(error=str(exc), action_taken=posted > 0, hint=exc.hint or CLICK_HINT)
        meta.update(exc.extra)
        return meta, None
    except Exception as exc:  # noqa: BLE001
        print(f"[freefall-control] click failed: {exc!r}", file=sys.stderr, flush=True)
        meta.update(error=str(exc) or exc.__class__.__name__, action_taken=posted > 0, hint=CLICK_HINT)
        return meta, None


def _preview_type(display: int, text: str) -> dict[str, Any]:
    meta = _control_base("type")
    meta["needs_confirmation"] = False
    try:
        _check_text(text)
        obs, target, index, displays = _observation_for(display)
        fg = _foreground_window()
        if fg["hwnd"] == 0 or obs.foreground.get("hwnd") != fg["hwnd"]:
            raise ControlError(
                "the foreground window changed since the last observation; call freefall_observe again before typing",
                hint=OBSERVE_FIRST,
                extra={"foreground_window": _trim_fg(fg), "observed_foreground": _trim_fg(obs.foreground)},
            )
        meta["preview"] = {
            "text_chars": len(text),
            "display": index,
            "foreground_window": _trim_fg(fg),
            "based_on_observation": {"frame_id": obs.frame_id, "age_s": round(time.monotonic() - obs.monotonic_at, 1)},
        }
    except ControlError as exc:
        meta.update(error=str(exc), hint=exc.hint or TYPE_HINT)
        meta.update(exc.extra)
        return meta
    except Exception as exc:  # noqa: BLE001
        meta.update(error=str(exc) or exc.__class__.__name__, hint=TYPE_HINT)
        return meta
    meta.update(
        needs_confirmation=True,
        error="confirmation required: nothing was typed",
        hint="先向店主说清要输入什么文字、输入到哪个窗口，得到明确同意后再以 confirm=true 重新调用；这次没有输入",
    )
    return meta


def _run_type(display: int, text: str) -> tuple[dict[str, Any], Shot | None, tuple[int, int] | None]:
    meta = _control_base("type")
    chunks_posted = 0
    pointer: tuple[int, int] | None = None
    try:
        _check_text(text)
        obs, target, index, displays = _observation_for(display)
        pointer = obs.pointer
        fg = _foreground_window()
        if fg["hwnd"] == 0 or obs.foreground.get("hwnd") != fg["hwnd"]:
            raise ControlError(
                "the foreground window changed since the last observation; call freefall_observe again before typing",
                hint=OBSERVE_FIRST,
                extra={"foreground_window": _trim_fg(fg), "observed_foreground": _trim_fg(obs.foreground)},
            )
        before = _capture_target(target, index, displays, obs.max_edge, obs.jpeg_quality)
        if (before.image.width, before.image.height) != (obs.shot_w, obs.shot_h):
            raise ControlError(f"screen geometry changed since the last observation; {OBSERVE_FIRST}", hint=OBSERVE_FIRST)
        drift = diff_score(obs.thumb, thumbnail(before.image))
        if drift > MAX_STALE_DIFF:
            raise ControlError(
                f"screen changed after the last observation (diff={drift:.1f}); {OBSERVE_FIRST} before typing",
                hint=OBSERVE_FIRST,
                extra={"screen_diff_since_observation": round(drift, 2)},
            )
        fg_before = _foreground_window()
        if fg_before["hwnd"] == 0 or fg_before["hwnd"] != obs.foreground.get("hwnd"):
            raise ControlError(
                "the foreground window changed while preparing to type; call freefall_observe again",
                hint=OBSERVE_FIRST,
                extra={"foreground_window": _trim_fg(fg_before), "observed_foreground": _trim_fg(obs.foreground)},
            )
        backend = _get_input_backend()
        chunks = _text_chunks(text)
        try:
            for chunk in chunks:
                backend.post(OSEvent("unicode", text=chunk))
                chunks_posted += 1
                time.sleep(0.01)
        except Exception as exc:  # noqa: BLE001
            meta.update(
                error=f"typing failed after {chunks_posted}/{len(chunks)} chunks: {exc}",
                action_taken=chunks_posted > 0,
                hint=TYPE_HINT,
            )
            return meta, None, pointer
        meta.update(
            action_taken=True,
            text_chars=len(text),
            chunks_posted=chunks_posted,
            based_on_observation={
                "frame_id": obs.frame_id,
                "age_s": round(time.monotonic() - obs.monotonic_at, 1),
                "screen_diff_since_observation": round(drift, 2),
            },
            foreground_window=_trim_fg(fg_before),
        )
        time.sleep(TYPE_SETTLE_S)
        try:
            after = _capture_target(target, index, displays, obs.max_edge, obs.jpeg_quality)
        except Exception as exc:  # noqa: BLE001
            meta.update(
                error=f"the text was typed but the after-action screenshot failed: {exc}",
                hint="文字可能已经打进去了，但无法确认；请让店主看输入框",
            )
            return meta, None, pointer
        meta.update(
            ok=True,
            action_taken=True,
            verification=_verification(before.image, after.image, pointer, _near_radius(obs)),
            foreground_after=_trim_fg(_foreground_window()),
            captured_at=after.meta.get("captured_at"),
            image=after.meta.get("image"),
        )
        return meta, after, pointer
    except ControlError as exc:
        meta.update(error=str(exc), action_taken=chunks_posted > 0, hint=exc.hint or TYPE_HINT)
        meta.update(exc.extra)
        return meta, None, pointer
    except Exception as exc:  # noqa: BLE001
        print(f"[freefall-control] type failed: {exc!r}", file=sys.stderr, flush=True)
        meta.update(error=str(exc) or exc.__class__.__name__, action_taken=chunks_posted > 0, hint=TYPE_HINT)
        return meta, None, pointer


def _content(meta: dict[str, Any], jpeg: bytes | None = None) -> list[Any]:
    blocks: list[Any] = [TextContent(type="text", text=json.dumps(meta, ensure_ascii=False))]
    if jpeg is not None:
        blocks.append(ImageContent(type="image", data=base64.b64encode(jpeg).decode("ascii"), mimeType="image/jpeg"))
    return blocks


def build_server() -> FastMCP:
    # Freefall 自带的 mcp/pydantic 版本需要先解析 SDK 的延迟注解（对齐 freefall/mcp/__init__.py）。
    Settings.model_rebuild()
    server = FastMCP(
        "freefall-observe",
        instructions=(
            "Screen observation plus controlled click/type for Xiaoyin on Windows. ALWAYS call freefall_observe first; "
            "freefall_click coordinates are pixels of the most recent freefall_observe image for that display. "
            "freefall_click and freefall_type inject real mouse/keyboard input. Pass confirm=true only after the user "
            "explicitly asked for that exact click or text; confirm=false performs nothing and returns a preview. "
            "freefall_observe reports the current foreground_window; freefall_type only types into the same foreground "
            "window it saw, so if the app you need is not in front, ask the user to bring it forward first. "
            "Both tools return an after-action screenshot plus a screen-difference hint: if the picture did not change, "
            "say so instead of claiming it worked. No keyboard shortcuts, Enter, drag, scroll, tasks or network."
        ),
    )
    lock = asyncio.Lock()

    @server.tool()
    async def freefall_observe(display: int = 0, max_edge: int = 1280, jpeg_quality: int = 75):
        """Take ONE fresh screenshot and return it as JPEG. It becomes the frame that freefall_click/freefall_type use for coordinates and foreground checks.

        Args:
            display: 0 = monitor under the mouse; 1..N = monitor index from the `displays` list (main first).
            max_edge: longest image edge in pixels, clamped to 640..1920 (default 1280; use 1920 for small text).
            jpeg_quality: JPEG quality, clamped to 50..90 (default 75).
        """
        async with lock:
            try:
                shot = await asyncio.to_thread(_take_shot, display, max_edge, jpeg_quality)
            except Exception as exc:  # noqa: BLE001 - a capture failure must not crash the MCP server
                print(f"[freefall-observe] capture failed: {exc}", file=sys.stderr, flush=True)
                return _content(_error_meta(exc))
            _remember(shot, inherit_pointer=True)
            return _content(shot.meta, shot.jpeg)

    @server.tool()
    async def freefall_click(
        x: int,
        y: int,
        display: int = 0,
        button: Literal["left", "right", "middle"] = "left",
        count: int = 1,
        confirm: bool = False,
    ):
        """Click the real mouse at (x, y): pixel coordinates in the most recent freefall_observe image for the same display.

        WORKFLOW: call freefall_observe first; tell the user exactly what you will click and wait for their explicit yes;
        then call with confirm=true. With confirm=false nothing happens (you only get a preview + reminder). The click is
        real SendInput and moves the pointer. Rejected if the observation is older than 3 minutes or the screen changed
        noticeably since; call freefall_observe again. Only left/right/middle, count 1 or 2. No shortcuts, Enter, drag,
        scroll, sending messages, deleting or passwords. Returns an after screenshot: if nothing changed, say so.

        Args:
            x: horizontal pixel coordinate in the latest freefall_observe image (0..image.width-1).
            y: vertical pixel coordinate in the latest freefall_observe image (0..image.height-1).
            display: same monitor index used for the observation; 0 = monitor under the mouse, 1..N from the `displays` list.
            button: left, right or middle.
            count: 1 (single click) or 2 (double click).
            confirm: must be true only after the user explicitly asked for this click.
        """
        async with lock:
            if not confirm:
                return _content(_preview_click(display, x, y, button, count))
            meta, after = await asyncio.to_thread(_run_click, display, x, y, button, count)
            if after is not None:
                obs = _remember(after, pointer=(int(x), int(y)))
                meta["after_observation_frame_id"] = obs.frame_id
            return _content(meta, after.jpeg if after is not None else None)

    @server.tool()
    async def freefall_type(text: str, display: int = 0, confirm: bool = False):
        """Type plain text into the foreground window with real keyboard input (SendInput). No Enter, shortcuts or newlines.

        WORKFLOW: call freefall_observe first; confirm the exact text and target window with the user; then call with
        confirm=true. With confirm=false nothing happens. Plain single-line text only (max 300 chars, no control
        characters). Rejected if the foreground window changed since the last observation or the screen changed
        noticeably; call freefall_observe again. Returns an after screenshot: if no text appears, say so. Never use it
        for passwords, sending messages, payments or anything irreversible.

        Args:
            text: plain single-line text to type (max 300 characters; no newlines/tabs/control characters).
            display: same monitor index used for the observation; 0 = monitor under the mouse, 1..N from the `displays` list.
            confirm: must be true only after the user explicitly asked for this text to be typed.
        """
        async with lock:
            if not confirm:
                return _content(_preview_type(display, text))
            meta, after, pointer = await asyncio.to_thread(_run_type, display, text)
            if after is not None:
                obs = _remember(after, pointer=pointer)
                meta["after_observation_frame_id"] = obs.frame_id
            return _content(meta, after.jpeg if after is not None else None)

    return server


def _self_test() -> int:
    try:
        shot = _take_shot(0, 1280, 75)
    except Exception as exc:  # noqa: BLE001
        print(json.dumps(_error_meta(exc), ensure_ascii=False))
        return 1
    meta = dict(shot.meta)
    meta["control"] = _control_health()
    print(json.dumps(meta, ensure_ascii=False))
    return 0


def main() -> int:
    if "--self-test" in sys.argv[1:]:
        return _self_test()
    build_server().run("stdio")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
