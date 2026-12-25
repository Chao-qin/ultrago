"""运行环境约定：console 地址、LLM 网关地址与桌面端脚本令牌。

终端直跑沿用 CONSOLE_URL / BCP_LLM_PORT；桌面端由 flow runner 注入
BCP_CONSOLE_URL、BCP_LLM_URL 和权限受限的 BCP_SCRIPT_TOKEN，脚本经它访问
内置 console 与 LLM 网关，不接触桌面端主令牌。
"""
from __future__ import annotations

import os


def console_url() -> str:
    return (os.environ.get("BCP_CONSOLE_URL") or os.environ.get("CONSOLE_URL") or "http://127.0.0.1:8790").rstrip("/")


def llm_base_url() -> str:
    url = (os.environ.get("BCP_LLM_URL") or os.environ.get("BCP_LLM_BASE_URL") or "").strip().rstrip("/")
    if url:
        return url[:-3] if url.endswith("/v1") else url
    port = os.environ.get("BCP_LLM_PORT", "11435").strip()
    if not port.isdigit() or int(port) == 0:
        port = "11435"
    return f"http://127.0.0.1:{port}"


def auth_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
    headers = dict(extra or {})
    token = (os.environ.get("BCP_SCRIPT_TOKEN") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers
