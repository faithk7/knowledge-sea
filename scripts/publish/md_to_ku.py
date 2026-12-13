#!/usr/bin/env python3
"""Convert a local Markdown file into Ku-compliant MDSL with pre-flight linting.

Usage:
  python3 md_to_ku.py --input doc.md --doc-id <ID> --output out.md --meta meta.json [--dry]
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys

DEFAULT_KU = str(pathlib.Path.home() / ".agents/skills/ku-doc-manage/bin/ku")
TARGET_W = 1180
IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
TAGLIKE = re.compile(r"</?([a-zA-Z][^<>]*)>")
MENTION_QS = re.compile(r"(\?t=mention&mt=doc&dt=doc)+")
SEP_ROW = re.compile(r"^\|[\s:|-]+\|$")
LIST_RE = re.compile(r"^(\s*[-*+]\s+|\s*\d+\.\s+)")


def run_ku(ku_bin: str, *args: str) -> dict:
    p = subprocess.run(["bash", ku_bin, *args], capture_output=True, text=True)
    out = p.stdout
    idx = out.find("{")
    if p.returncode != 0 or idx < 0:
        raise RuntimeError(f"ku {args[0]} failed (rc={p.returncode}): {out[:300]} {p.stderr[:300]}")
    return json.loads(out[idx:])


def fetch_doc_context(ku_bin: str, doc_id: str) -> dict:
    js = run_ku(ku_bin, "query-content", "--doc-id", doc_id, "--protocol", "json")
    content = (js.get("result") or {}).get("content") or []
    title = ""
    if content and content[0].get("type") == "title":
        title = "".join(c.get("text", "") for c in content[0].get("children") or []).strip()
    imgs, diagrams = [], 0

    def walk(nodes):
        nonlocal diagrams
        for n in nodes or []:
            t = n.get("type")
            if t == "diagram":
                diagrams += 1
            elif t == "image":
                d = n.get("data") or {}
                src = n.get("src") or d.get("src")
                if src:
                    imgs.append(src)
            walk(n.get("children"))

    walk(content[1:])
    return {"title": title, "images": imgs, "diagrams": diagrams}


def img_url(doc_id: str, attach_id: str) -> str:
    return f"https://rte.weiyun.baidu.com/wiki/attach/image/api/imageDownloadAddress?attachId={attach_id}&docGuid={doc_id}"


def file_sha12(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()[:12]


def upload_image(ku_bin: str, doc_id: str, path: pathlib.Path, cache: dict) -> str:
    key = f"{doc_id}:{path.resolve()}:{file_sha12(path)}"
    if key in cache:
        return cache[key]
    js = run_ku(ku_bin, "upload-attachment", "--doc-id", doc_id, "--file", str(path.resolve()))
    aid = (js.get("result") or {}).get("attachId")
    if not aid:
        raise RuntimeError(f"upload-attachment missing attachId for {path}: {js}")
    url = img_url(doc_id, aid)
    cache[key] = url
    return url


def esc_block_body(code: str) -> str:
    code = code.replace("<br/>", "&lt;br/&gt;").replace("<br />", "&lt;br/&gt;").replace("<br>", "&lt;br/&gt;")
    return TAGLIKE.sub(lambda m: "&lt;" + m.group(0)[1:], code)


def esc_title(t: str) -> str:
    return t.replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;").replace(">", "&gt;")


def bold_md_to_tag(s: str) -> str:
    def repl(m):
        inner = m.group(1)
        if inner.strip() in ("与", "和", "、", "及"):
            return inner
        return f"<b>{inner.strip()}</b>"
    return re.sub(r"\*\*([^*]{1,120}?)\*\*", repl, s).replace("**", "")


def esc_cell_para(s: str) -> str:
    s = s.replace(r"\|", "|")
    s = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    codes = []
    s = re.sub(r"`([^`]*)`", lambda m: codes.append(m.group(1)) or f"\x00{len(codes)-1}\x00", s)
    s = bold_md_to_tag(s)
    s = re.sub(r"\x00(\d+)\x00", lambda m: f"<code>{codes[int(m.group(1))]}</code>", s)
    return s


def split_md_row(line: str, expected_cols: int | None = None) -> list[str]:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith(r"\|"):
        s = s[:-1]
    # Protect pipes inside inline-code spans first so unescaped `a | b` never splits cells
    protected = []
    def _hide_code(m):
        protected.append(m.group(0))
        return f"\x01{len(protected)-1}\x01"
    s_safe = re.sub(r"`[^`]*`", _hide_code, s)
    parts = re.split(r"(?<!\\)\|", s_safe)
    restored = [re.sub(r"\x01(\d+)\x01", lambda m: protected[int(m.group(1))], p).strip() for p in parts]
    # Common markdown typo: bare `object | null` outside backticks in a Type column
    if expected_cols and len(restored) == expected_cols + 1:
        for idx in range(len(restored) - 1):
            if restored[idx + 1] in ("null", "undefined") and re.match(r"^[A-Za-z0-9_\[\]{}]+$", restored[idx]):
                merged = restored[:idx] + [f"{restored[idx]} | {restored[idx + 1]}"] + restored[idx + 2:]
                if len(merged) == expected_cols:
                    return merged
    return restored


def cell_disp_len(c: str) -> int:
    plain = re.sub(r"<br\s*/?>", "\n", c)
    plain = plain.replace("**", "").replace("`", "").replace(r"\|", "|")
    best = 0
    for seg in plain.split("\n"):
        w = sum(1.6 if ord(ch) > 127 else 1.0 for ch in seg.strip())
        if w > best:
            best = w
    return int(round(best))


def calc_widths(rows: list[list[str]]) -> list[int]:
    ncol = len(rows[0])
    if ncol == 2:
        fm = max((len(re.sub(r"[`*]", "", r[0])) for r in rows if r), default=0)
        w1 = max(240, min(600, fm * 8 + 40))
        return [w1, TARGET_W - w1]
    weights = []
    for c in range(ncol):
        lens = sorted(cell_disp_len(r[c]) for r in rows if c < len(r))
        med = lens[len(lens) // 2] if lens else 8
        mx = lens[-1] if lens else 8
        weights.append(min(90, max(8, 0.55 * med + 0.45 * min(mx, 90))))
    total_w = sum(weights) or ncol
    min_col = 110 if ncol >= 5 else (120 if ncol == 4 else 160)
    raw = [max(min_col, int(round(TARGET_W * w / total_w))) for w in weights]
    diff = TARGET_W - sum(raw)
    order = sorted(range(ncol), key=lambda idx: raw[idx], reverse=(diff < 0))
    k = 0
    while diff != 0:
        idx = order[k % ncol]
        step = 1 if diff > 0 else -1
        if raw[idx] + step >= min_col:
            raw[idx] += step
            diff -= step
        k += 1
    return raw


def convert_table(md_rows: list[str], start_line: int) -> tuple[list[str], dict]:
    raw_data = [r for r in md_rows if not SEP_ROW.match(r.strip())]
    if not raw_data:
        return md_rows, {"rows": 0, "cols": 0, "converted": False, "widths": []}
    hdr = split_md_row(raw_data[0])
    ncol = len(hdr)
    rows = [hdr]
    for offset, r in enumerate(raw_data[1:], 1):
        cells = split_md_row(r, expected_cols=ncol)
        if len(cells) not in (1, ncol):
            raise ValueError(f"Table near line {start_line} row {offset}: got {len(cells)} cols, expected {ncol}: {cells}")
        rows.append(cells)

    # Link-bearing tables stay pipe Markdown (rule 11 / 12: mentions & links break inside <td><p>)
    has_links = any(("](" in c) or ("![" in c) for row in rows for c in row)
    if has_links:
        cleaned = []
        for r in md_rows:
            if SEP_ROW.match(r.strip()):
                cleaned.append(r)
            else:
                cleaned.append(re.sub(r"。\s*(?=\|)", "", r))
        return cleaned, {"rows": len(rows), "cols": ncol, "converted": False, "widths": []}

    widths = calc_widths(rows)
    h = ["<table>", "  <colgroup>"] + [f'    <col width="{w}" />' for w in widths] + ["  </colgroup>"]
    for r_idx, row in enumerate(rows):
        if len(row) == 1:
            cell = row[0].rstrip("。")
            h.append(f'  <tr><td colspan="{ncol}"><p>{esc_cell_para(cell)}</p></td></tr>')
            continue
        tds = []
        for cell in row:
            segs = re.split(r"<br\s*/?>", cell)
            ps = []
            for seg in segs:
                seg = seg.strip()
                if seg.endswith("。"):
                    seg = seg[:-1]
                inner = esc_cell_para(seg)
                if r_idx == 0 and not inner.startswith("<b>"):
                    inner = f"<b>{inner}</b>"
                ps.append(f"<p>{inner}</p>")
            tds.append("<td>" + "".join(ps) + "</td>")
        h.append("  <tr>" + "".join(tds) + "</tr>")
    h.append("</table>")
    return h, {"rows": len(rows), "cols": ncol, "converted": True, "widths": widths}


def main():
    ap = argparse.ArgumentParser(description="Convert Markdown to Ku-compliant MDSL.")
    ap.add_argument("--input", required=True, help="Path to local Markdown file")
    ap.add_argument("--doc-id", required=True, help="Target Ku document ID")
    ap.add_argument("--output", required=True, help="Output MDSL markdown path")
    ap.add_argument("--meta", help="Optional JSON stats manifest path for ku_publish_verify.py")
    ap.add_argument("--ku-bin", default=os.environ.get("KU_BIN", DEFAULT_KU), help="Path to ku CLI")
    ap.add_argument("--img-cache", help="JSON cache path for uploaded image attachIds")
    ap.add_argument("--upload-images", action="store_true", help="Upload local images via ku upload-attachment")
    ap.add_argument("--reuse-existing-images", action="store_true", help="Map inline local images 1-to-1 to existing doc images when counts match")
    ap.add_argument("--offline", action="store_true", help="Skip querying live Ku doc metadata")
    ap.add_argument("--keep-h1", action="store_true", help="Do not drop duplicate leading H1")
    ap.add_argument("--no-code-titles", action="store_true", help="Keep fenced non-mermaid code blocks instead of titled <blockcode>")
    ap.add_argument("--keep-ku-links", action="store_true", help="Keep [label](https://ku...) links instead of bare URL mentions")
    ap.add_argument("--keep-anchors", action="store_true", help="Keep HTML <a id> and #anchor links")
    ap.add_argument("--dry", action="store_true", help="Dry run: do not upload images")
    args = ap.parse_args()

    src_path = pathlib.Path(args.input).resolve()
    base_dir = src_path.parent
    text = src_path.read_text(encoding="utf-8")
    warnings = []

    ctx = {"title": "", "images": [], "diagrams": 0}
    if not args.offline:
        try:
            ctx = fetch_doc_context(args.ku_bin, args.doc_id)
        except Exception as e:
            warnings.append(f"Could not inspect live Ku doc ({e}); continuing offline")

    if ctx["diagrams"] > 0:
        warnings.append(f"DANGER: Target doc has {ctx['diagrams']} native <diagram> block(s) — DO NOT cover!")

    # 1. Strip duplicate leading H1 if it matches live Ku page title (or title + parenthetical)
    lines = text.splitlines()
    dropped_h1 = False
    if not args.keep_h1 and lines and lines[0].startswith("# "):
        h1_txt = re.sub(r'<a id="[^"]+"></a>', "", lines[0][2:]).strip()
        page_title = ctx["title"]
        if not page_title or h1_txt == page_title or h1_txt.startswith(page_title + "（") or h1_txt.startswith(page_title + "("):
            lines = lines[1:]
            while lines and not lines[0].strip():
                lines.pop(0)
            dropped_h1 = True
    text = "\n".join(lines) + "\n"

    # 2. Strip HTML <a id> and dead #anchor links
    if not args.keep_anchors:
        text = re.sub(r'<a id="[^"]+"></a>', "", text)
        # Drop pure anchor-TOC navigation lines (2+ #anchor links separated by · or |)
        cleaned_lines = []
        for l in text.splitlines():
            if len(re.findall(r"\[[^\]]+\]\(#[^)]+\)", l)) >= 3 and re.match(r"^\s*\[", l):
                continue
            # Convert remaining inline [Label](#anchor) to plain Label
            l = re.sub(r"\[([^\]]+)\]\(#[^)]+\)", r"\1", l)
            cleaned_lines.append(l)
        text = "\n".join(cleaned_lines) + "\n"

    # 3. Strip Ku mention query pollution
    text = MENTION_QS.sub("", text)

    # 4. Handle local images & report non-image local links
    cache_path = pathlib.Path(args.img_cache) if args.img_cache else pathlib.Path(str(args.output) + ".img-cache.json")
    img_cache = json.loads(cache_path.read_text(encoding="utf-8")) if cache_path.exists() else {}

    inline_local_imgs = [m.group(2) for m in re.finditer(r"!\[([^\]]*)\]\(([^)]+)\)", text)
                         if not m.group(2).startswith(("http://", "https://"))]
    reuse_map = {}
    if args.reuse_existing_images and inline_local_imgs and len(inline_local_imgs) == len(ctx["images"]):
        for local_src, remote_url in zip(inline_local_imgs, ctx["images"]):
            reuse_map[local_src] = remote_url
    elif args.reuse_existing_images and inline_local_imgs:
        warnings.append(f"Cannot auto-reuse images: local inline count ({len(inline_local_imgs)}) != live doc image count ({len(ctx['images'])})")

    non_image_local_links = []
    unresolved_local_imgs = []

    def replace_img_or_link(m):
        is_embed = m.group(0).startswith("!")
        label, target = m.group(1), m.group(2).strip()
        if target.startswith(("http://", "https://", "#", "mailto:")):
            return m.group(0)
        rel_clean = target.split("#")[0]
        local_file = (base_dir / rel_clean).resolve()
        if local_file.suffix.lower() in IMG_EXTS:
            if target in reuse_map:
                return f"{'!' if is_embed else ''}[{label}]({reuse_map[target]})"
            if args.upload_images and not args.dry:
                if not local_file.exists():
                    unresolved_local_imgs.append(target)
                    return m.group(0)
                url = upload_image(args.ku_bin, args.doc_id, local_file, img_cache)
                return f"{'!' if is_embed else ''}[{label}]({url})"
            unresolved_local_imgs.append(target)
            return m.group(0)
        non_image_local_links.append((label, target))
        return m.group(0)

    text = re.sub(r"!?\[([^\]]*)\]\(([^)]+)\)", replace_img_or_link, text)
    if args.upload_images and not args.dry and img_cache:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps(img_cache, ensure_ascii=False, indent=2), encoding="utf-8")

    # 5. Convert Ku doc links to clean bare URLs outside bold/italic (unless --keep-ku-links)
    if not args.keep_ku_links:
        # Handle italic captions containing Ku links: *caption（来源：[label](ku_url)）* -> *caption*（来源：ku_url）
        text = re.sub(
            r"\*([^\n*]+)（来源：\[[^\]]+\]\((https://ku\.baidu-int\.com/[^)\s]+)\)）\*",
            r"*\1*（来源：\2）",
            text,
        )
        # Convert remaining [label](https://ku.baidu-int.com/...) outside tables to bare URLs
        lines_ku = []
        in_code = False
        for l in text.splitlines():
            if l.strip().startswith("```"):
                in_code = not in_code
            if not in_code and not l.startswith("|") and "ku.baidu-int.com" in l:
                l = re.sub(r"\[([^\]]+)\]\((https://ku\.baidu-int\.com/[^)\s]+)\)", r" \2 ", l)
                l = re.sub(r"([（：])\s+(https://ku\.baidu-int\.com/)", r"\1\2", l)
                l = re.sub(r"(https://ku\.baidu-int\.com/[^\s）)]+)\s+([）)，。、])", r"\1\2", l)
                l = re.sub(r"  +(https://ku\.baidu-int\.com/)", r" \1", l)
                l = re.sub(r"(https://ku\.baidu-int\.com/\S+)  +", r"\1 ", l)
            lines_ku.append(l)
        text = "\n".join(lines_ku) + "\n"

    # 6. Process code blocks (Mermaid -> preview blockcode; non-mermaid -> titled <blockcode> or fenced)
    lines = text.splitlines()
    out_lines = []
    i = 0
    mermaid_count = 0
    code_count = 0
    code_titles = []
    jsx_line_warnings = []

    while i < len(lines):
        m_fence = re.match(r"^```([A-Za-z0-9_+-]*)\s*$", lines[i].strip())
        if m_fence:
            lang = m_fence.group(1) or "plain"
            start_lno = i + 1
            j = i + 1
            body_lines = []
            while j < len(lines) and not re.match(r"^```\s*$", lines[j].strip()):
                body_lines.append(lines[j])
                j += 1
            if lang == "mermaid":
                mermaid_count += 1
                cleaned = [b for b in body_lines if b.strip()]
                body = esc_block_body("\n".join(cleaned)).rstrip()
                if out_lines and out_lines[-1].strip():
                    out_lines.append("")
                out_lines.append('<blockcode lang="mermaid" view="preview">')
                out_lines.extend(body.splitlines())
                out_lines.append("</blockcode>")
                out_lines.append("")
            else:
                code_count += 1
                for offset, b in enumerate(body_lines, 1):
                    if b.lstrip().startswith("<") and lang not in ("html", "xml"):
                        jsx_line_warnings.append((start_lno + offset, b.strip()[:60]))

                title = ""
                if not args.no_code_titles:
                    cap_idx = len(out_lines) - 1
                    while cap_idx >= 0 and not out_lines[cap_idx].strip():
                        cap_idx -= 1
                    if cap_idx >= 0:
                        prev = out_lines[cap_idx].strip()
                        if (prev.startswith("**") and (prev.endswith("：**") or prev.endswith("**：") or prev.endswith("**"))
                                and not prev.startswith("**核心结论") and "https://" not in prev):
                            raw_cap = prev.strip("*").rstrip("：:").strip().replace("`", "")
                            if raw_cap and len(raw_cap) <= 140:
                                title = raw_cap
                                out_lines = out_lines[:cap_idx]

                if title:
                    code_titles.append((lang, title))
                    ku_lang = "plain" if lang in ("text", "txt", "plain") else lang
                    if ku_lang == "plain":
                        cleaned = []
                        for b in body_lines:
                            if b.strip() == "":
                                if cleaned and not cleaned[-1].startswith("────"):
                                    cleaned.append("────────────────────────────────────────────────────────────")
                            else:
                                cleaned.append(b)
                        while cleaned and cleaned[0].startswith("────"):
                            cleaned.pop(0)
                        while cleaned and cleaned[-1].startswith("────"):
                            cleaned.pop()
                    else:
                        cleaned = [b for b in body_lines if b.strip() != ""]
                    body = esc_block_body("\n".join(cleaned)).replace("\\", "\\\\").rstrip()
                    if out_lines and out_lines[-1].strip():
                        out_lines.append("")
                    out_lines.append(f'<blockcode lang="{ku_lang}" title="{esc_title(title)}">')
                    out_lines.extend(body.splitlines())
                    out_lines.append("</blockcode>")
                    out_lines.append("")
                else:
                    code_titles.append((lang, ""))
                    body = "\n".join(body_lines).replace("\\", "\\\\")
                    if out_lines and out_lines[-1].strip():
                        out_lines.append("")
                    out_lines.append(f"```{lang}")
                    out_lines.extend(body.splitlines())
                    out_lines.append("```")
                    out_lines.append("")
            i = j + 1
            continue
        out_lines.append(lines[i])
        i += 1

    # 7. Convert tables to 1180px HTML <table> (keeping link-bearing tables as pipe Markdown)
    final_lines = []
    table_meta = []
    i = 0
    while i < len(out_lines):
        if out_lines[i].startswith("|"):
            start = i + 1
            rows = []
            while i < len(out_lines) and out_lines[i].startswith("|"):
                rows.append(out_lines[i])
                i += 1
            converted_lines, meta = convert_table(rows, start)
            table_meta.append(meta)
            if final_lines and final_lines[-1].strip():
                final_lines.append("")
            final_lines.extend(converted_lines)
            final_lines.append("")
            continue
        final_lines.append(out_lines[i])
        i += 1

    # 8. Group into blocks, strip paragraph-final 。, and insert &nbsp; spacers
    blocks = []
    i = 0
    while i < len(final_lines):
        s = final_lines[i].strip()
        if not s:
            i += 1
            continue
        if s.startswith("<blockcode"):
            j = i + 1
            while j < len(final_lines) and final_lines[j].strip() != "</blockcode>":
                j += 1
            kind = "diagram" if 'lang="mermaid"' in s else "code"
            blocks.append((kind, final_lines[i:j + 1]))
            i = j + 1
        elif s.startswith("```"):
            j = i + 1
            while j < len(final_lines) and not final_lines[j].strip().startswith("```"):
                j += 1
            blocks.append(("code", final_lines[i:j + 1]))
            i = j + 1
        elif s.startswith("<table>"):
            j = i + 1
            while j < len(final_lines) and final_lines[j].strip() != "</table>":
                j += 1
            blocks.append(("table", final_lines[i:j + 1]))
            i = j + 1
        elif s.startswith("|"):
            j = i
            while j < len(final_lines) and final_lines[j].startswith("|"):
                j += 1
            blocks.append(("table", final_lines[i:j]))
            i = j
        elif s.startswith("!["):
            blocks.append(("image", [final_lines[i]]))
            i += 1
        elif s.startswith("#"):
            blocks.append(("heading", [final_lines[i]]))
            i += 1
        elif s == "---":
            blocks.append(("hr", [final_lines[i]]))
            i += 1
        elif s.startswith(">"):
            j = i
            while j < len(final_lines) and final_lines[j].strip().startswith(">"):
                j += 1
            blocks.append(("quote", final_lines[i:j]))
            i = j
        elif LIST_RE.match(final_lines[i]):
            j = i
            while j < len(final_lines) and final_lines[j].strip() and LIST_RE.match(final_lines[j]):
                j += 1
            blocks.append(("list", final_lines[i:j]))
            i = j
        else:
            j = i
            while (j < len(final_lines) and final_lines[j].strip()
                   and not final_lines[j].strip().startswith(("<blockcode", "```", "<table>", "|", "![", "#", "---", ">"))
                   and not LIST_RE.match(final_lines[j])):
                j += 1
            chunk = list(final_lines[i:j])
            is_caption = len(chunk) == 1 and chunk[0].strip().startswith("*") and not chunk[0].strip().startswith("**")
            if not is_caption and chunk[-1].rstrip().endswith("。"):
                chunk[-1] = chunk[-1].rstrip()[:-1]
            blocks.append(("caption" if is_caption else "para", chunk))
            i = j

    emitted = []
    spacers = 0
    for idx, (kind, chunk) in enumerate(blocks):
        emitted.extend(chunk)
        emitted.append("")
        if idx + 1 < len(blocks):
            next_kind = blocks[idx + 1][0]
            if kind in ("table", "diagram", "code", "image", "caption") and next_kind == "para":
                emitted.append("&nbsp;")
                emitted.append("")
                spacers += 1

    result = "\n".join(emitted).rstrip() + "\n"
    out_path = pathlib.Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(result, encoding="utf-8")

    # 9. Pre-flight lint audit
    bold_hazards = []
    long_headings = []
    in_raw = False
    for lno, l in enumerate(result.splitlines(), 1):
        st = l.strip()
        if st.startswith(("<blockcode", "<table>")) or st.startswith("```"):
            in_raw = not in_raw if st.startswith("```") else True
            continue
        if st in ("</blockcode>", "</table>"):
            in_raw = False
            continue
        if in_raw:
            continue
        if st.startswith("#"):
            ht = st.lstrip("#").strip()
            if len(ht) > 28:
                long_headings.append((lno, len(ht), ht))
            continue
        for m in re.finditer(r"\*\*([^*]+)\*\*", l):
            inner = m.group(1)
            if "`" in inner or "@" in inner or "https://" in inner:
                bold_hazards.append((lno, m.group(0)))
        if re.search(r"\*\*[「」]|[「」]\*\*|\*\*。", l):
            bold_hazards.append((lno, "adj-punct: " + l[:80]))

    img_count = len(re.findall(r"!\[[^\]]*\]\([^)]+\)", result))
    titled_count = sum(1 for _, t in code_titles if t)
    meta = {
        "doc_id": args.doc_id,
        "page_title": ctx["title"],
        "dropped_h1": dropped_h1,
        "mermaid_count": mermaid_count,
        "code_count": code_count,
        "code_titled": titled_count,
        "image_count": img_count,
        "table_count": len(table_meta),
        "tables": table_meta,
        "spacer_count": spacers,
        "bold_hazards": bold_hazards,
        "unresolved_local_images": unresolved_local_imgs,
        "non_image_local_links": non_image_local_links,
        "jsx_line_warnings": jsx_line_warnings,
        "long_headings": long_headings,
        "warnings": warnings,
    }
    if args.meta:
        meta_path = pathlib.Path(args.meta)
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")

    summary = {k: v for k, v in meta.items() if k != "tables"}
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    print(f"Tables: {len(table_meta)} ({sum(1 for t in table_meta if t['converted'])} HTML 1180px, "
          f"{sum(1 for t in table_meta if not t['converted'])} pipe-markdown)")


if __name__ == "__main__":
    main()
