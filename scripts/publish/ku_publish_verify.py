#!/usr/bin/env python3
"""Safely cover-write, publish, and JSON-verify a Ku doc against a meta manifest.

Usage:
  python3 ku_publish_verify.py --doc-id <ID> --username <UUAP> --markdown out.md --meta meta.json
"""
import argparse
import json
import os
import pathlib
import re
import subprocess
import sys
import time

DEFAULT_KU = str(pathlib.Path.home() / ".agents/skills/ku-doc-manage/bin/ku")


def run_ku(ku_bin: str, *args: str) -> dict:
    p = subprocess.run(["bash", ku_bin, *args], capture_output=True, text=True)
    out = p.stdout
    idx = out.find("{")
    if p.returncode != 0 or idx < 0:
        raise RuntimeError(f"ku {args[0]} failed (rc={p.returncode}): {out[:400]} {p.stderr[:400]}")
    return json.loads(out[idx:])


def text_of(node) -> str:
    if isinstance(node, dict):
        t = node.get("text", "")
        for c in node.get("children") or []:
            t += text_of(c)
        return t
    return ""


def is_glob_stars(plain: str) -> bool:
    stripped = re.sub(r"/\*\*|\*\*/|\*\*\.", "", plain)
    return "**" not in stripped


def audit_doc_json(content: list) -> dict:
    title = ""
    if content and content[0].get("type") == "title":
        title = text_of(content[0]).strip()
    stats = {
        "title": title,
        "heading": 0,
        "dup_h1": 0,
        "diagram": 0,
        "image": 0,
        "table": 0,
        "tables": [],
        "mermaid": 0,
        "mermaid_preview": 0,
        "mermaid_badview": 0,
        "code": 0,
        "code_titled": 0,
        "spacer": 0,
        "lit_bold": 0,
        "lit_bold_samples": [],
        "para_period": 0,
        "cell_period": 0,
        "bold_runs": 0,
    }
    first_heading_seen = False

    def walk(nodes, in_cell=False):
        nonlocal first_heading_seen
        for n in nodes or []:
            t = n.get("type")
            if t == "heading":
                stats["heading"] += 1
                if not first_heading_seen:
                    first_heading_seen = True
                    htxt = text_of(n).strip()
                    if n.get("level") == 1 and title and (htxt == title or htxt.startswith(title + "（") or htxt.startswith(title + "(")):
                        stats["dup_h1"] += 1
            elif t == "diagram":
                stats["diagram"] += 1
            elif t == "image":
                stats["image"] += 1
            elif t == "table":
                stats["table"] += 1
                rows = n.get("children") or []
                cols = len(rows[0].get("children") or []) if rows else 0
                w = list((n.get("data") or {}).get("width") or [])
                stats["tables"].append({"rows": len(rows), "cols": cols, "width": w})
            elif t == "block-code":
                if n.get("language") == "mermaid":
                    stats["mermaid"] += 1
                    if n.get("view") == "preview":
                        stats["mermaid_preview"] += 1
                    else:
                        stats["mermaid_badview"] += 1
                else:
                    stats["code"] += 1
                    if n.get("title"):
                        stats["code_titled"] += 1
            elif t == "paragraph":
                txt = text_of(n)
                if txt == "\u00a0":
                    stats["spacer"] += 1
                elif txt.endswith("。"):
                    if in_cell:
                        stats["cell_period"] += 1
                    else:
                        stats["para_period"] += 1
                plain = "".join(c.get("text", "") for c in n.get("children") or [] if isinstance(c, dict) and "type" not in c)
                if "**" in plain and not is_glob_stars(plain):
                    stats["lit_bold"] += 1
                    stats["lit_bold_samples"].append(plain[:100])
            elif t in ("list-item", "unordered-list-item", "ordered-list-item"):
                plain = "".join(c.get("text", "") for c in n.get("children") or [] if isinstance(c, dict) and "type" not in c)
                if "**" in plain and not is_glob_stars(plain):
                    stats["lit_bold"] += 1
                    stats["lit_bold_samples"].append(plain[:100])
            for c in n.get("children") or []:
                if isinstance(c, dict) and c.get("bold"):
                    stats["bold_runs"] += 1
            walk(n.get("children"), in_cell=(in_cell or t == "table-cell"))

    walk(content[1:])
    return stats


def compare(got: dict, exp: dict) -> list[str]:
    errs = []
    if got["dup_h1"] != 0:
        errs.append(f"dup_h1={got['dup_h1']} (expected 0)")
    if got["mermaid"] != exp["mermaid_count"]:
        errs.append(f"mermaid={got['mermaid']} (expected {exp['mermaid_count']})")
    if got["mermaid_badview"] != 0:
        errs.append(f"mermaid_badview={got['mermaid_badview']} (expected 0)")
    if got["code"] != exp["code_count"]:
        errs.append(f"code={got['code']} (expected {exp['code_count']})")
    if got["code_titled"] != exp["code_titled"]:
        errs.append(f"code_titled={got['code_titled']} (expected {exp['code_titled']})")
    if got["image"] < exp["image_count"]:
        errs.append(f"image={got['image']} (expected >= {exp['image_count']})")
    if got["spacer"] < exp["spacer_count"]:
        errs.append(f"spacer={got['spacer']} (expected >= {exp['spacer_count']})")
    if got["lit_bold"] != 0:
        errs.append(f"lit_bold={got['lit_bold']} samples={got['lit_bold_samples'][:3]}")
    if got["para_period"] != 0:
        errs.append(f"para_period={got['para_period']} (expected 0)")
    if got["cell_period"] != 0:
        errs.append(f"cell_period={got['cell_period']} (expected 0)")
    if got["table"] != exp["table_count"]:
        errs.append(f"table={got['table']} (expected {exp['table_count']})")
    else:
        for idx, (gt, et) in enumerate(zip(got["tables"], exp["tables"]), 1):
            if gt["rows"] != et["rows"] or gt["cols"] != et["cols"]:
                errs.append(f"T{idx}: shape {gt['rows']}x{gt['cols']} != expected {et['rows']}x{et['cols']}")
            elif et.get("converted") and gt["width"][:gt["cols"]] != et["widths"]:
                errs.append(f"T{idx}: widths {gt['width'][:gt['cols']]} != expected {et['widths']}")
    return errs


def main():
    ap = argparse.ArgumentParser(description="Cover-write, publish, and verify a Ku doc.")
    ap.add_argument("--doc-id", required=True)
    ap.add_argument("--username", required=True)
    ap.add_argument("--markdown", required=True, help="MDSL markdown payload file")
    ap.add_argument("--meta", required=True, help="Expected stats JSON produced by md_to_ku.py")
    ap.add_argument("--ku-bin", default=os.environ.get("KU_BIN", DEFAULT_KU))
    ap.add_argument("--allow-diagram-overwrite", action="store_true", help="Override native <diagram> guard")
    ap.add_argument("--wait", type=int, default=15, help="Seconds to wait before first read-back check")
    ap.add_argument("--retries", type=int, default=4, help="Read-back retry count for propagation lag")
    args = ap.parse_args()

    md = pathlib.Path(args.markdown).read_text(encoding="utf-8")
    exp = json.loads(pathlib.Path(args.meta).read_text(encoding="utf-8"))

    # 1. Pre-flight native <diagram> guard
    pre_js = run_ku(args.ku_bin, "query-content", "--doc-id", args.doc_id, "--protocol", "json")
    pre_stats = audit_doc_json((pre_js.get("result") or {}).get("content") or [])
    if pre_stats["diagram"] > 0 and not args.allow_diagram_overwrite:
        print(f"ABORT: Target doc {args.doc_id} has {pre_stats['diagram']} native <diagram> block(s). "
              "Cover would destroy them.", file=sys.stderr)
        sys.exit(2)

    # 2. Cover edit (auto-publishes by default)
    op = json.dumps({"mode": "cover", "markdown": md}, ensure_ascii=False)
    res = run_ku(args.ku_bin, "edit-mdsl-content", "--doc-id", args.doc_id, "--username", args.username, "--operation", op)
    pub = res.get("publish") or (res.get("result") or {}).get("publish") or {}
    pub_status = pub.get("status")
    print(f"edit-mdsl-content ok; publish.status={pub_status!r} ({pub.get('message', '')})")

    if pub_status not in ("done", "submitted"):
        pub_res = run_ku(args.ku_bin, "publish-doc", "--doc-id", args.doc_id, "--username", args.username)
        print("publish-doc:", json.dumps(pub_res.get("result") or pub_res, ensure_ascii=False))

    # 3. Propagation wait + read-back verification retries
    last_errs = []
    last_got = None
    for attempt in range(1, args.retries + 1):
        delay = args.wait if attempt == 1 else 10
        if pub_status == "submitted" and attempt == 1:
            delay = max(delay, 32)
        time.sleep(delay)
        post_js = run_ku(args.ku_bin, "query-content", "--doc-id", args.doc_id, "--protocol", "json")
        last_got = audit_doc_json((post_js.get("result") or {}).get("content") or [])
        last_errs = compare(last_got, exp)
        if not last_errs:
            print(f"VERIFIED (attempt {attempt}/{args.retries}):")
            print(json.dumps({k: v for k, v in last_got.items() if k not in ("tables", "lit_bold_samples")}, ensure_ascii=False, indent=2))
            sys.exit(0)
        print(f"Attempt {attempt}/{args.retries} mismatches (may be propagation lag): {last_errs}")

    print("VERIFICATION FAILED:", file=sys.stderr)
    for e in last_errs:
        print("  -", e, file=sys.stderr)
    sys.exit(1)


if __name__ == "__main__":
    main()
