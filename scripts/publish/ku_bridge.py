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


def ku_knowledge_segments(url: str) -> list[str] | None:
    if not isinstance(url, str) or not re.match(r"(?i)^https?://", url.strip()):
        return None
    clean = re.split(r"[?#]", url.strip(), maxsplit=1)[0]
    marker = "/knowledge/"
    if marker not in clean:
        return None
    return [segment for segment in clean.split(marker, 1)[1].split("/") if segment]


def is_full_ku_doc_url(url: str, doc_id: str) -> bool:
    segments = ku_knowledge_segments(url)
    return bool(segments and len(segments) == 4 and segments[3] == doc_id)


def string_at(value: Any, path: list[str]) -> str | None:
    current = value
    for key in path:
        if not isinstance(current, dict):
            return None
        current = current.get(key)
    return current.strip() if isinstance(current, str) and current.strip() else None


def json_from_stdout(stdout: str) -> dict[str, Any] | None:
    start = stdout.find("{")
    if start < 0:
        return None
    try:
        parsed = json.loads(stdout[start:])
    except Exception:
        return None
    return parsed if isinstance(parsed, dict) else None


def doc_url_from_query_payload(payload: dict[str, Any], doc_id: str) -> str | None:
    result = payload.get("result") if isinstance(payload.get("result"), dict) else payload
    for path in (["docInfo", "url"], ["url"], ["docUrl"], ["docInfo", "docUrl"]):
        url = string_at(result, path)
        if url and is_full_ku_doc_url(url, doc_id):
            return url
    return None


def query_ku_doc_url(ku_bin: str, doc_id: str, username: str | None = None) -> str | None:
    try:
        queried = subprocess.run(
            ["bash", ku_bin, "query-content", "--doc-id", doc_id, "--show-doc-info=true", "--protocol", "json"],
            capture_output=True,
            text=True,
            timeout=8,
        )
    except Exception:
        return None
    if queried.returncode != 0:
        return None
    payload = json_from_stdout(queried.stdout)
    if not payload:
        return None
    direct = doc_url_from_query_payload(payload, doc_id)
    if direct:
        return direct
    result = payload.get("result") if isinstance(payload.get("result"), dict) else payload
    repo_id = next((value for value in (
        string_at(result, ["docInfo", "repositoryGuid"]),
        string_at(result, ["repositoryGuid"]),
        string_at(result, ["repoId"]),
        string_at(result, ["docInfo", "repoId"]),
    ) if value), None)
    if not repo_id:
        return None
    try:
        user_args = ["bash", ku_bin, "query-user-info"]
        if username:
            user_args.extend(["--username", username])
        user_info = subprocess.run(user_args, capture_output=True, text=True, timeout=8)
    except Exception:
        return None
    info_payload = json_from_stdout(user_info.stdout)
    info = info_payload.get("result") if isinstance(info_payload, dict) and isinstance(info_payload.get("result"), dict) else info_payload
    personal_repo = info.get("userPersonalRepo") if isinstance(info, dict) else None
    personal_repo_id = string_at(personal_repo, ["repositoryGuid"])
    personal_repo_url = (string_at(personal_repo, ["url"]) or "").rstrip("/")
    if repo_id == personal_repo_id and ku_knowledge_segments(personal_repo_url) and len(ku_knowledge_segments(personal_repo_url) or []) == 3:
        return f"{personal_repo_url}/{doc_id}"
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
        doc_url = query_ku_doc_url(args.ku_bin, args.doc_id, args.username)
        if not doc_url:
            result(False, stage="publish", docId=args.doc_id, verified=True, error="Ku 发布已验证，但无法解析完整 4 段文档链接", meta=meta)
            return 1
        result(
            True,
            stage="publish",
            docId=args.doc_id,
            docUrl=doc_url,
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
