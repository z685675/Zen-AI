#!/usr/bin/env python3
"""Deterministic Format, Structure, Caption & Typography Auditor (CN + EN)."""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from _doc_loader import LoadedDocument, load_document

DEFAULT_RULES: dict[str, Any] = {
    "expected_zh_font": "",
    "expected_en_font": "",
    "expected_body_pt": None,
    "require_three_line_table": True,
    "require_en_abstract": False,
    "abstract_zh_min_chars": 150,
    "abstract_zh_max_chars": 1200,
    "abstract_en_min_words": 80,
    "abstract_en_max_words": 500,
    "min_keywords": 3,
    "max_keywords": 8,
}

PLACEHOLDER_RE = re.compile(
    r"(?:\b(?:TBD|TODO|FIXME|XXX|INSERT\s+(?:FIGURE|TABLE|CITATION|DATA))\b|待补充|待完善|此处填写|占位符|\[待填\])",
    re.IGNORECASE,
)

# Captions: 表 1 / 表2-1 / 表 3.2 / Table 1 / TABLE I / 图 1 / Fig. 2 / Figure 2-1
TABLE_CAPTION_RE = re.compile(
    r"^(?:表\s*(\d+(?:[-.\u2013]\d+)?)|(?:Table|TABLE)\s*(\d+(?:[-.\u2013]\d+)?|[IVXLC]+))\b"
)
FIG_CAPTION_RE = re.compile(
    r"^(?:图\s*(\d+(?:[-.\u2013]\d+)?)|(?:Fig(?:ure)?\.?)\s*(\d+(?:[-.\u2013]\d+)?))\b",
    re.IGNORECASE,
)

# In-text cross references
TABLE_REF_ZH_RE = re.compile(r"(?:见|如|由|在|据|参考)?表\s*(\d+(?:[-.\u2013]\d+)?)")
TABLE_REF_EN_RE = re.compile(r"\b(?:Table|TABLE)s?\s*(\d+(?:[-.\u2013]\d+)?|[IVXLC]+)\b")
FIG_REF_ZH_RE = re.compile(r"(?:见|如|由|在|据|参考)?图\s*(\d+(?:[-.\u2013]\d+)?)")
FIG_REF_EN_RE = re.compile(r"\b(?:Fig(?:ure)?\.?)\s*(\d+(?:[-.\u2013]\d+)?)\b", re.IGNORECASE)

SECTION_NUM_RE = re.compile(r"^(\d+(?:\.\d+)*)\s+\S+")


def _finding(
    severity: str, category: str, location: str, issue: str, evidence: str, suggestion: str
) -> dict[str, str]:
    return {
        "severity": severity,
        "category": category,
        "location": location,
        "issue": issue,
        "evidence": evidence[:240],
        "suggestion": suggestion,
    }


def _norm_id(raw: str) -> str:
    return raw.replace("\u2013", "-").replace(".", "-").strip().upper()


def _check_sequence_gaps(ids: list[str], kind: str) -> list[dict[str, str]]:
    findings: list[dict[str, str]] = []
    # Check duplicate IDs first
    counts = Counter(ids)
    for cid, cnt in counts.items():
        if cnt > 1:
            findings.append(
                _finding(
                    "P1",
                    "caption_numbering",
                    f"{kind} {cid}",
                    f"Duplicate {kind} caption number '{cid}' appears {cnt} times",
                    f"All {kind} IDs: {ids}",
                    f"Ensure every {kind} has a unique sequential number.",
                )
            )

    # Pure integer sequence check (1, 2, 3...)
    int_ids = [int(x) for x in ids if re.fullmatch(r"\d+", x)]
    if len(int_ids) >= 2:
        expected = list(range(1, max(int_ids) + 1))
        missing = [str(n) for n in expected if n not in int_ids]
        if missing:
            findings.append(
                _finding(
                    "P1",
                    "caption_numbering",
                    f"{kind} sequence",
                    f"Missing {kind} number(s): {', '.join(missing)}",
                    f"Detected sequence: {int_ids}",
                    f"Renumber {kind} captions continuously without gaps and update in-text cross-references.",
                )
            )
        if int_ids != sorted(int_ids):
            findings.append(
                _finding(
                    "P1",
                    "caption_numbering",
                    f"{kind} sequence",
                    f"{kind} captions appear out of ascending order",
                    f"Detected order: {int_ids}",
                    f"Order {kind} captions monotonically by appearance.",
                )
            )

    # Chapter-based sequence check (e.g. 2-1, 2-2, 2-4)
    chap_groups: dict[str, list[int]] = {}
    for x in ids:
        m = re.fullmatch(r"(\d+)-(\d+)", x)
        if m:
            chap_groups.setdefault(m.group(1), []).append(int(m.group(2)))
    for chap, nums in chap_groups.items():
        missing = [f"{chap}-{n}" for n in range(1, max(nums) + 1) if n not in nums]
        if missing:
            findings.append(
                _finding(
                    "P1",
                    "caption_numbering",
                    f"{kind} chapter {chap}",
                    f"Missing chapter-based {kind} number(s): {', '.join(missing)}",
                    f"Chapter {chap} {kind} IDs: {[f'{chap}-{n}' for n in nums]}",
                    f"Fix chapter {chap} {kind} numbering so it starts at {chap}-1 without gaps.",
                )
            )
    return findings


def audit_format(doc: LoadedDocument, rules: dict[str, Any]) -> dict[str, Any]:
    findings: list[dict[str, str]] = []

    # 1. Heading hierarchy & section numbering checks
    prev_level = 0
    section_nums: list[tuple[int, str, str]] = []
    for p in doc.paragraphs:
        if p.heading_level is not None:
            if prev_level > 0 and p.heading_level > prev_level + 1:
                findings.append(
                    _finding(
                        "P2",
                        "heading_hierarchy",
                        f"Paragraph {p.index}",
                        f"Heading level jumps from H{prev_level} to H{p.heading_level}",
                        p.text[:120],
                        f"Use H{prev_level + 1} before introducing H{p.heading_level}.",
                    )
                )
            prev_level = p.heading_level
            sm = SECTION_NUM_RE.match(p.text.strip())
            if sm:
                section_nums.append((p.index, sm.group(1), p.text[:80]))

    # Check sibling section numbering gaps (e.g. 2.1 -> 2.3)
    siblings: dict[str, list[tuple[int, int, str]]] = {}
    for p_idx, num_str, title in section_nums:
        parts = [int(x) for x in num_str.split(".")]
        prefix = ".".join(str(x) for x in parts[:-1])
        siblings.setdefault(prefix, []).append((p_idx, parts[-1], title))
    for prefix, items in siblings.items():
        nums = [n for _, n, _ in items]
        if len(nums) >= 2:
            missing = [n for n in range(1, max(nums) + 1) if n not in nums]
            if missing:
                label = f"{prefix}." if prefix else ""
                miss_str = ", ".join(f"{label}{m}" for m in missing)
                findings.append(
                    _finding(
                        "P1",
                        "section_numbering",
                        f"Paragraph {items[0][0]}",
                        f"Section numbering gap detected: missing {miss_str}",
                        f"Found sibling numbers: {[f'{label}{n}' for n in nums]}",
                        "Verify section numbering continuity and rebuild Word table of contents.",
                    )
                )

    # 2. Abstract & keywords checks
    zh_abs_paras = [p.text for p in doc.paragraphs if p.section_hint == "abstract_zh"]
    en_abs_paras = [p.text for p in doc.paragraphs if p.section_hint == "abstract_en"]
    # Remove heading lines
    zh_abs_body = "\n".join(x for x in zh_abs_paras if not re.match(r"^(?:摘\s*要|中文摘要)$", x.strip()))
    en_abs_body = "\n".join(
        x for x in en_abs_paras if not re.match(r"^(?:abstract|english abstract)$", x.strip(), re.I)
    )

    if doc.language in ("zh", "bilingual"):
        if not zh_abs_body.strip():
            findings.append(
                _finding(
                    "P1",
                    "structure",
                    "Abstract (CN)",
                    "Chinese abstract section ('摘要') not detected",
                    "No dedicated Chinese abstract heading found.",
                    "Include a clear '摘要' section followed by '关键词'.",
                )
            )
        else:
            zh_len = len(re.findall(r"[\u4e00-\u9fffA-Za-z0-9]", zh_abs_body))
            if zh_len < int(rules["abstract_zh_min_chars"]):
                findings.append(
                    _finding(
                        "P2",
                        "abstract_length",
                        "Abstract (CN)",
                        f"Chinese abstract appears short ({zh_len} chars < {rules['abstract_zh_min_chars']})",
                        zh_abs_body[:140],
                        "Expand Chinese abstract to cover research background, methods, key results, and conclusions.",
                    )
                )
            elif zh_len > int(rules["abstract_zh_max_chars"]):
                findings.append(
                    _finding(
                        "P2",
                        "abstract_length",
                        "Abstract (CN)",
                        f"Chinese abstract exceeds typical limit ({zh_len} chars > {rules['abstract_zh_max_chars']})",
                        zh_abs_body[:140],
                        "Tighten Chinese abstract to meet thesis/journal word limits.",
                    )
                )
        if rules.get("require_en_abstract") and not en_abs_body.strip():
            findings.append(
                _finding(
                    "P1",
                    "structure",
                    "Abstract (EN)",
                    "English Abstract required by rules but not detected",
                    "Missing 'Abstract' section.",
                    "Add matching English Abstract and Keywords.",
                )
            )
    elif doc.language == "en":
        if not en_abs_body.strip():
            findings.append(
                _finding(
                    "P1",
                    "structure",
                    "Abstract",
                    "English 'Abstract' section not detected",
                    "No dedicated Abstract heading found.",
                    "Include a structured or unstructured Abstract section.",
                )
            )
        else:
            en_words = len(re.findall(r"[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*", en_abs_body))
            if en_words < int(rules["abstract_en_min_words"]):
                findings.append(
                    _finding(
                        "P2",
                        "abstract_length",
                        "Abstract",
                        f"Abstract appears short ({en_words} words < {rules['abstract_en_min_words']})",
                        en_abs_body[:140],
                        "Check target journal abstract word-count requirements.",
                    )
                )
            elif en_words > int(rules["abstract_en_max_words"]):
                findings.append(
                    _finding(
                        "P2",
                        "abstract_length",
                        "Abstract",
                        f"Abstract appears long ({en_words} words > {rules['abstract_en_max_words']})",
                        en_abs_body[:140],
                        "Trim abstract to fit target venue word limit.",
                    )
                )

    # Keywords check
    kw_matches = [
        p
        for p in doc.paragraphs
        if re.match(r"^(?:关\s*键\s*词|key\s*words?)\s*[：:]", p.text.strip(), re.IGNORECASE)
    ]
    if not kw_matches:
        findings.append(
            _finding(
                "P2",
                "structure",
                "Keywords",
                "Keywords line ('关键词：' / 'Keywords:') not detected",
                "No paragraph starting with Keywords / 关键词 found.",
                "Add 3–6 standardized keywords right after the abstract.",
            )
        )
    else:
        for kp in kw_matches:
            after = re.sub(r"^(?:关\s*键\s*词|key\s*words?)\s*[：:]\s*", "", kp.text.strip(), flags=re.I)
            kws = [k.strip() for k in re.split(r"[;；,，、]", after) if k.strip()]
            if len(kws) < int(rules["min_keywords"]) or len(kws) > int(rules["max_keywords"]):
                findings.append(
                    _finding(
                        "P2",
                        "keywords_count",
                        f"Paragraph {kp.index}",
                        f"Keyword count ({len(kws)}) outside expected range [{rules['min_keywords']}, {rules['max_keywords']}]",
                        kp.text[:140],
                        "Adjust keyword count and separate consistently with semicolons.",
                    )
                )

    # 3. Figure & Table captions + cross-reference checks
    table_caption_ids: list[str] = []
    fig_caption_ids: list[str] = []
    table_caption_paras: set[int] = set()
    fig_caption_paras: set[int] = set()

    for p in doc.paragraphs:
        if p.section_hint == "references":
            continue
        txt = p.text.strip()
        if len(txt) <= 140:
            tm = TABLE_CAPTION_RE.match(txt)
            if tm:
                cid = _norm_id(tm.group(1) or tm.group(2))
                table_caption_ids.append(cid)
                table_caption_paras.add(p.index)
            fm = FIG_CAPTION_RE.match(txt)
            if fm:
                cid = _norm_id(fm.group(1) or fm.group(2))
                fig_caption_ids.append(cid)
                fig_caption_paras.add(p.index)

    findings.extend(_check_sequence_gaps(table_caption_ids, "Table"))
    findings.extend(_check_sequence_gaps(fig_caption_ids, "Figure"))

    table_refs: set[str] = set()
    fig_refs: set[str] = set()
    for p in doc.paragraphs:
        if p.section_hint == "references":
            continue
        if p.index not in table_caption_paras:
            for m in TABLE_REF_ZH_RE.finditer(p.text):
                table_refs.add(_norm_id(m.group(1)))
            for m in TABLE_REF_EN_RE.finditer(p.text):
                table_refs.add(_norm_id(m.group(1)))
        if p.index not in fig_caption_paras:
            for m in FIG_REF_ZH_RE.finditer(p.text):
                fig_refs.add(_norm_id(m.group(1)))
            for m in FIG_REF_EN_RE.finditer(p.text):
                fig_refs.add(_norm_id(m.group(1)))

    table_cap_set = set(table_caption_ids)
    fig_cap_set = set(fig_caption_ids)

    for ref in sorted(table_refs - table_cap_set):
        findings.append(
            _finding(
                "P1",
                "cross_reference",
                f"Table {ref}",
                f"In-text reference to Table {ref} has no matching table caption",
                f"Referenced Table {ref}, but captions found: {table_caption_ids}",
                f"Verify whether Table {ref} was deleted or renumbered and fix the in-text citation.",
            )
        )
    for cap in sorted(table_cap_set - table_refs):
        findings.append(
            _finding(
                "P2",
                "cross_reference",
                f"Table {cap}",
                f"Table {cap} caption exists but is never referenced in the body text",
                f"Table {cap} is absent from in-text references {sorted(table_refs)}",
                f"Cite Table {cap} in the surrounding narrative (e.g., '如表 {cap} 所示' / 'as shown in Table {cap}').",
            )
        )
    for ref in sorted(fig_refs - fig_cap_set):
        findings.append(
            _finding(
                "P1",
                "cross_reference",
                f"Figure {ref}",
                f"In-text reference to Figure {ref} has no matching figure caption",
                f"Referenced Figure {ref}, but captions found: {fig_caption_ids}",
                f"Verify whether Figure {ref} was deleted or renumbered and fix the in-text citation.",
            )
        )
    for cap in sorted(fig_cap_set - fig_refs):
        findings.append(
            _finding(
                "P2",
                "cross_reference",
                f"Figure {cap}",
                f"Figure {cap} caption exists but is never referenced in the body text",
                f"Figure {cap} is absent from in-text references {sorted(fig_refs)}",
                f"Discuss and explicitly reference Figure {cap} in the text.",
            )
        )

    # 4. DOCX Three-line table check & caption presence
    if doc.format == "docx":
        for tbl in doc.tables:
            cap_hint = tbl.caption_above if TABLE_CAPTION_RE.match(tbl.caption_above.strip()) else ""
            if not cap_hint and not TABLE_CAPTION_RE.match(tbl.caption_below.strip()):
                findings.append(
                    _finding(
                        "P2",
                        "table_caption",
                        f"Table #{tbl.index}",
                        f"Word table #{tbl.index} has no standard caption immediately above it",
                        f"Text above: '{tbl.caption_above[:80]}'",
                        "Place a numbered caption (e.g., '表 1 ...' or 'Table 1. ...') directly above the table.",
                    )
                )
            elif not cap_hint and TABLE_CAPTION_RE.match(tbl.caption_below.strip()):
                findings.append(
                    _finding(
                        "P2",
                        "table_caption",
                        f"Table #{tbl.index}",
                        f"Table #{tbl.index} caption appears below the table instead of above it",
                        tbl.caption_below[:100],
                        "Move the table caption above the table per standard Chinese/English academic convention.",
                    )
                )

            if rules.get("require_three_line_table", True) and tbl.borders.explicit_border_checked:
                if tbl.borders.has_vertical_borders:
                    findings.append(
                        _finding(
                            "P2",
                            "three_line_table",
                            f"Table #{tbl.index} ({cap_hint[:40] or 'untitled'})",
                            "Table contains vertical borders (violates three-line academic table standard / 非三线表)",
                            "Detected visible left/right/insideV XML borders.",
                            "Remove all vertical borders and keep only top, header-bottom, and table-bottom rules.",
                        )
                    )
                if tbl.borders.has_inside_horizontal_borders and len(tbl.rows) > 3:
                    findings.append(
                        _finding(
                            "P2",
                            "three_line_table",
                            f"Table #{tbl.index} ({cap_hint[:40] or 'untitled'})",
                            "Table contains gridlines between body rows (violates three-line table standard)",
                            f"Table has {len(tbl.rows)} rows with visible insideH borders.",
                            "Remove horizontal borders between data rows, leaving only the 3 academic lines.",
                        )
                    )

        # 5. Body font & size consistency (DOCX)
        body_paras = [
            p
            for p in doc.paragraphs
            if p.section_hint == "body"
            and p.heading_level is None
            and p.index not in table_caption_paras
            and p.index not in fig_caption_paras
            and len(p.text) >= 25
        ]
        size_counter: Counter[float] = Counter()
        for p in body_paras:
            for sz in p.font_sizes_pt:
                size_counter[sz] += 1
        dominant_pt = rules.get("expected_body_pt") or (size_counter.most_common(1)[0][0] if size_counter else None)
        if dominant_pt is not None:
            outlier_paras = [
                p for p in body_paras if p.font_sizes_pt and all(abs(sz - float(dominant_pt)) >= 1.5 for sz in p.font_sizes_pt)
            ]
            if outlier_paras:
                sample = ", ".join(f"P{p.index}({p.font_sizes_pt}pt)" for p in outlier_paras[:6])
                findings.append(
                    _finding(
                        "P2",
                        "typography",
                        f"{len(outlier_paras)} body paragraph(s)",
                        f"Inconsistent body font size detected (expected ~{dominant_pt}pt)",
                        sample,
                        f"Standardize body text font size to {dominant_pt}pt across all main paragraphs.",
                    )
                )

        exp_zh_font = (rules.get("expected_zh_font") or "").strip()
        if exp_zh_font:
            bad_font_paras = [
                p
                for p in body_paras
                if re.search(r"[\u4e00-\u9fff]", p.text) and p.fonts and exp_zh_font not in p.fonts
            ]
            if bad_font_paras:
                sample = ", ".join(f"P{p.index}({p.fonts[:2]})" for p in bad_font_paras[:6])
                findings.append(
                    _finding(
                        "P2",
                        "typography",
                        f"{len(bad_font_paras)} body paragraph(s)",
                        f"Body font does not match required Chinese font '{exp_zh_font}'",
                        sample,
                        f"Apply '{exp_zh_font}' consistently to body paragraphs.",
                    )
                )

    # 6. Placeholders & punctuation hygiene (CN + EN)
    mixed_punct_hits: list[str] = []
    double_space_hits: list[str] = []
    for p in doc.paragraphs:
        if p.section_hint == "references":
            continue
        pm = PLACEHOLDER_RE.search(p.text)
        if pm:
            findings.append(
                _finding(
                    "P0",
                    "placeholder",
                    f"Paragraph {p.index}",
                    f"Unfinished placeholder '{pm.group(0)}' left in manuscript",
                    p.text[:140],
                    "Replace placeholder with finalized content before submission.",
                )
            )
        if doc.language in ("zh", "bilingual"):
            # Half-width comma/semicolon/colon directly between CJK characters
            if re.search(r"[\u4e00-\u9fff][,;!?][\u4e00-\u9fff]", p.text):
                mixed_punct_hits.append(f"P{p.index}: {p.text[:60]}")
        if "   " in p.text:
            double_space_hits.append(f"P{p.index}")

    if mixed_punct_hits:
        findings.append(
            _finding(
                "P2",
                "punctuation",
                f"{len(mixed_punct_hits)} paragraph(s)",
                "Half-width English punctuation (, ; ! ?) used between Chinese characters",
                "; ".join(mixed_punct_hits[:4]),
                "Replace with standard full-width Chinese punctuation (，；！？).",
            )
        )
    if double_space_hits:
        findings.append(
            _finding(
                "P2",
                "whitespace",
                f"{len(double_space_hits)} paragraph(s)",
                "Multiple consecutive spaces detected in body text",
                ", ".join(double_space_hits[:8]),
                "Normalize spacing and use Word paragraph indents/tabs instead of manual spaces.",
            )
        )

    counts = Counter(f["severity"] for f in findings)
    return {
        "auditor": "audit_format",
        "document": doc.to_summary(),
        "metrics": {
            "table_captions": table_caption_ids,
            "figure_captions": fig_caption_ids,
            "table_refs": sorted(table_refs),
            "figure_refs": sorted(fig_refs),
            "word_tables_parsed": len(doc.tables),
            "summary_counts": {"P0": counts["P0"], "P1": counts["P1"], "P2": counts["P2"]},
        },
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit CN/EN paper format, structure, captions, and typography.")
    parser.add_argument("paper", help="Path to .docx, .pdf, .tex, .md, or .txt manuscript")
    parser.add_argument("--lang", choices=["auto", "zh", "en", "bilingual"], default="auto")
    parser.add_argument("--rules", help="Optional path to custom school/journal JSON rules")
    parser.add_argument("--json", dest="json_out", help="Write structured JSON report to this path")
    args = parser.parse_args()

    doc = load_document(args.paper)
    if args.lang != "auto":
        doc.language = args.lang

    rules = dict(DEFAULT_RULES)
    if args.rules:
        custom = json.loads(Path(args.rules).read_text(encoding="utf-8"))
        rules.update(custom)

    report = audit_format(doc, rules)
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    c = report["metrics"]["summary_counts"]
    print(
        f"[audit_format] {Path(doc.path).name} ({doc.format}, lang={doc.language}) -> "
        f"P0={c['P0']}, P1={c['P1']}, P2={c['P2']}"
    )
    for f in report["findings"][:20]:
        print(f"  [{f['severity']}] ({f['category']}) {f['location']}: {f['issue']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
