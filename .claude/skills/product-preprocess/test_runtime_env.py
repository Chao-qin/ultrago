import importlib
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))

import runtime_env


class RuntimeEnvTests(unittest.TestCase):
    def test_console_url_prefers_desktop_env_and_keeps_cli_fallback(self):
        with patch.dict(os.environ, {"BCP_CONSOLE_URL": "http://127.0.0.1:5555/", "CONSOLE_URL": "http://127.0.0.1:8790"}, clear=False):
            self.assertEqual(runtime_env.console_url(), "http://127.0.0.1:5555")
        with patch.dict(os.environ, {"CONSOLE_URL": "http://127.0.0.1:9000"}, clear=False):
            os.environ.pop("BCP_CONSOLE_URL", None)
            self.assertEqual(runtime_env.console_url(), "http://127.0.0.1:9000")
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(runtime_env.console_url(), "http://127.0.0.1:8790")

    def test_llm_base_url_uses_gateway_url_and_ignores_zero_port(self):
        with patch.dict(os.environ, {"BCP_LLM_URL": "http://127.0.0.1:5555/__bcp/llm/", "BCP_LLM_PORT": "0"}, clear=False):
            self.assertEqual(runtime_env.llm_base_url(), "http://127.0.0.1:5555/__bcp/llm")
        with patch.dict(os.environ, {"BCP_LLM_BASE_URL": "http://127.0.0.1:5555/__bcp/llm/v1"}, clear=False):
            os.environ.pop("BCP_LLM_URL", None)
            self.assertEqual(runtime_env.llm_base_url(), "http://127.0.0.1:5555/__bcp/llm")
        with patch.dict(os.environ, {"BCP_LLM_PORT": "0"}, clear=True):
            self.assertEqual(runtime_env.llm_base_url(), "http://127.0.0.1:11435")
        with patch.dict(os.environ, {"BCP_LLM_PORT": "11436"}, clear=True):
            self.assertEqual(runtime_env.llm_base_url(), "http://127.0.0.1:11436")

    def test_auth_headers_only_add_bearer_for_script_token(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(runtime_env.auth_headers({"Accept": "application/json"}), {"Accept": "application/json"})
        with patch.dict(os.environ, {"BCP_SCRIPT_TOKEN": "scoped"}, clear=True):
            self.assertEqual(runtime_env.auth_headers({"Accept": "application/json"}), {"Accept": "application/json", "Authorization": "Bearer scoped"})

    def test_llm_client_and_detect_share_the_desktop_gateway_url_and_token(self):
        with patch.dict(os.environ, {"BCP_LLM_URL": "http://127.0.0.1:5555/__bcp/llm", "BCP_SCRIPT_TOKEN": "scoped", "BCP_LLM_PORT": "0"}, clear=False):
            import llm_client
            importlib.reload(llm_client)
            from projection import detect
            importlib.reload(detect)
            self.assertEqual(llm_client.LOCAL_HOST, "http://127.0.0.1:5555/__bcp/llm")
            self.assertEqual(detect.LOCAL_HOST, "http://127.0.0.1:5555/__bcp/llm")
            self.assertEqual(llm_client.auth_headers()["Authorization"], "Bearer scoped")
            self.assertEqual(detect.auth_headers()["Authorization"], "Bearer scoped")
        # 恢复模块级常量，避免影响同进程后续测试。
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("BCP_LLM_URL", None)
            os.environ.pop("BCP_SCRIPT_TOKEN", None)
            os.environ.pop("BCP_LLM_PORT", None)
            import llm_client
            importlib.reload(llm_client)
            from projection import detect
            importlib.reload(detect)


if __name__ == "__main__":
    unittest.main()
