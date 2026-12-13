#!/usr/bin/env python3
"""JSONL bridge for the vendored Ku markdown/publish scripts.

The bridge is deliberately thin: workers can consume one JSON object per line while
all Ku CLI interactions stay in md_to_ku.py and ku_publish_verify.py.
"""
import argparse
import json
import os
import pathlib
import re
import subprocess
import sys
from typing import Any

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_KU = str(pathlib.Path.home() / ".agents/skills/ku-doc-manage/bin/ku")
SECRET_VALUE = re.compile(
    r"(?i)((?:token|secret|password|passwd|ak|sk|access[_-]?key|secret[_-]?key)\s*[=:]\s*)[^\s,;]+"
)
SECRET_QUERY = re.compile(r"(?i)((?:token|secret|password|ak|sk)=)[^&\s]+")


def redact(text: str) -> str:
    text = SECRET_VALUE.sub(r"\1[redacted]", text)
    return SECRET_QUERY.sub(r"\1[redacted]", text)


def emit(obj: dict[str, Any]) -> None:
    print(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), flush=True)


def progress(stage: str, message: str, **extra: Any) -> None:
    emit({"type": "progress", "stage": stage, "message": redact(message), **extra})


def result(ok: bool, **extra: Any) -> None:
    emit({"type": "result", "ok": ok, **extra})


def run_child(stage: str, argv: list[str]) -> tuple[int, str]:
    progress(stage, "start", command=pathlib.Path(argv[1]).name)
    env = os.environ.copy()
    # The vendored scripts read KU_BIN; workers configure KU_BIN_PATH.
    if env.get("KU_BIN_PATH") and "--ku-bin" not in argv:
        argv.extend(["--ku-bin", env["KU_BIN_PATH"]])
    proc = subprocess.Popen(
        argv,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        env=env,
        errors="replace",
    )
    lines: list[str] = []
    assert proc.stdout is not None
    for line in proc.stdout:
        line = line.rstrip("\n")
        lines.append(line)
        if line.strip():
            progress(stage, line)
    rc = proc.wait()
    return rc, "\n".join(lines)


def parse_verified_counts(output: str) -> dict[str, Any] | None:
    marker = output.find("VERIFIED")
    if marker < 0:
        return None
    start = output.find("{", marker)
    if start < 0:
        return None
    try:
        parsed, _ = json.JSONDecoder().raw_decode(output[start:])
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def read_json_file(path: str | None) -> dict[str, Any] | None:
    if not path:
        return None
    try:
        return json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None


def prepare(args: argparse.Namespace) -> int:
    argv = [
        sys.executable,
        str(SCRIPT_DIR / "md_to_ku.py"),
        "--input", args.input,
        "--doc-id", args.doc_id,
        "--output", args.output,
    ]
    if args.meta:
        argv.extend(["--meta", args.meta])
    for flag in ("offline", "keep-h1", "no-code-titles", "keep-ku-links", "keep-anchors", "dry", "upload-images", "reuse-existing-images"):
        if getattr(args, flag.replace("-", "_"), False):
            argv.append(f"--{flag}")
    if args.img_cache:
        argv.extend(["--img-cache", args.img_cache])
    if args.ku_bin:
        argv.extend(["--ku-bin", args.ku_bin])
    rc, output = run_child("prepare", argv)
    meta = read_json_file(args.meta)
    if rc == 0:
        result(True, stage="prepare", output=args.output, meta=meta)
        return 0
    result(False, stage="prepare", error=redact(output[-2000:]), exitCode=rc)
    return rc


def publish(args: argparse.Namespace) -> int:
    argv = [
        sys.executable,
        str(SCRIPT_DIR / "ku_publish_verify.py"),
        "--doc-id", args.doc_id,
        "--username", args.username,
        "--markdown", args.markdown,
        "--meta", args.meta,
        "--wait", str(args.wait),
        "--retries", str(args.retries),
    ]
    if args.allow_diagram_overwrite:
        argv.append("--allow-diagram-overwrite")
    if args.ku_bin:
        argv.extend(["--ku-bin", args.ku_bin])
    rc, output = run_child("publish", argv)
    meta = read_json_file(args.meta)
    if rc == 0:
        result(
            True,
            stage="publish",
            docId=args.doc_id,
            docUrl=f"https://ku.baidu-int.com/knowledge/{args.doc_id}",
            verified=True,
            verifiedCounts=parse_verified_counts(output),
            meta=meta,
        )
        return 0
    result(False, stage="publish", docId=args.doc_id, verified=False, error=redact(output[-2000:]), exitCode=rc)
    return rc


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="JSONL bridge for Ku markdown publishing.")
    sub = parser.add_subparsers(dest="command", required=True)

    def add_ku_bin(p: argparse.ArgumentParser) -> None:
        p.add_argument("--ku-bin", default=os.environ.get("KU_BIN_PATH") or os.environ.get("KU_BIN") or DEFAULT_KU)

    def add_prepare(p: argparse.ArgumentParser) -> None:
        p.add_argument("--input", required=True)
        p.add_argument("--doc-id", required=True)
        p.add_argument("--output", required=True)
        p.add_argument("--meta")
        p.add_argument("--img-cache")
        p.add_argument("--upload-images", action="store_true")
        p.add_argument("--reuse-existing-images", action="store_true")
        p.add_argument("--offline", action="store_true")
        p.add_argument("--keep-h1", action="store_true")
        p.add_argument("--no-code-titles", action="store_true")
        p.add_argument("--keep-ku-links", action="store_true")
        p.add_argument("--keep-anchors", action="store_true")
        p.add_argument("--dry", action="store_true")

    def add_publish(p: argparse.ArgumentParser) -> None:
        p.add_argument("--doc-id", required=True)
        p.add_argument("--username", required=True)
        p.add_argument("--markdown", required=True)
        p.add_argument("--meta", required=True)
        p.add_argument("--allow-diagram-overwrite", action="store_true")
        p.add_argument("--wait", type=int, default=15)
        p.add_argument("--retries", type=int, default=4)

    p_prepare = sub.add_parser("prepare")
    add_ku_bin(p_prepare)
    add_prepare(p_prepare)
    p_prepare.set_defaults(func=prepare)

    p_publish = sub.add_parser("publish")
    add_ku_bin(p_publish)
    add_publish(p_publish)
    p_publish.set_defaults(func=publish)

    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    try:
        rc = args.func(args)
    except Exception as exc:
        result(False, error=redact(str(exc)))
        rc = 1
    sys.exit(rc)


if __name__ == "__main__":
    main()
