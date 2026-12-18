"""从源码启动 Kemo Flow Heavy 网页工作台。"""

import argparse
import re
import shutil
import subprocess
import sys
import webbrowser
from pathlib import Path


ROOT = Path(__file__).resolve().parent
STARTUP = re.compile(r"^http://([\d.]+|\[[\da-fA-F:]+\]):(\d+) — gateway\.only = ")


def require_tool(name: str) -> str:
    path = shutil.which(name)
    if path is None:
        raise RuntimeError(f"找不到 {name}，请按 README 的「源码开发环境」安装并加入 PATH。")
    return path


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, allow_abbrev=False,
        epilog="其余参数原样传给 kemo serve，例如 --config、--data-dir、--host、--port。",
    )
    parser.add_argument("--no-browser", action="store_true", help="只启动宿主，不打开浏览器")
    args, serve_args = parser.parse_known_args()

    cargo = require_tool("cargo")
    require_tool("node")
    pnpm = require_tool("pnpm")
    if not (ROOT / "apps/studio/node_modules").is_dir():
        subprocess.run([pnpm, "install"], cwd=ROOT, check=True)
    if not (ROOT / "apps/studio/dist/index.html").is_file():
        subprocess.run([pnpm, "build"], cwd=ROOT, check=True)

    command = [cargo, "run", "-p", "kemo-cli", "--", "serve", *serve_args]
    print("正在启动工作台，按 Ctrl+C 退出宿主。", flush=True)
    if args.no_browser:
        return subprocess.call(command, cwd=ROOT)

    # CLI 在绑定端口后向 stderr 写入启动摘要，不受 RUST_LOG 级别影响。
    with subprocess.Popen(
        command, cwd=ROOT, stderr=subprocess.PIPE, encoding="utf-8", errors="replace"
    ) as host:
        if host.stderr is None:
            return host.wait()
        opened = False
        for line in host.stderr:
            print(line, end="", file=sys.stderr, flush=True)
            if not opened and (match := STARTUP.match(line)):
                opened = True
                address, port = match.groups()
                address = {"0.0.0.0": "127.0.0.1", "[::]": "[::1]"}.get(address, address)
                url = f"http://{address}:{port}/"
                try:
                    if webbrowser.open(url):
                        continue
                except (webbrowser.Error, OSError):
                    pass
                print(f"请手动打开 {url}", flush=True)
        return host.wait()


if __name__ == "__main__":
    try:
        status = main()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"启动失败：{error}", file=sys.stderr)
        status = 1
    if status and sys.platform == "win32" and sys.stdin.isatty() and len(sys.argv) == 1:
        input("请检查上方错误，按回车关闭窗口。")
    sys.exit(status)
