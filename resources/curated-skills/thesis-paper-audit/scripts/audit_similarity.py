#!/usr/bin/env python3
"""Deterministic Local Similarity, Self-Duplication & Group Cross-Check Auditor (CN + EN).

Computes dual-script (CJK character n-grams + English word shingles) overlap:
  1. Single-document internal self-duplication across paragraphs/chapters.
  2. Pairwise cross-checking across a folder of student/group papers or against --corpus.

IMPORTANT SCOPE: Local/corpus pre-check ONLY. Does NOT query CNKI, Wanfang, VIP,
Turnitin, or iThenticate and cannot replace official plagiarism reports.
"""

from __future__ import annotations

import argparse
import heapq
import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from _doc_loader import LoadedDocument, iter_supported_documents, load_document

SCOPE_DISCLAIMER = (
    "本地/授权文集预检结果，仅覆盖本文稿内部自查与指定本地文件夹对比，"
    "未接入知网（CNKI）、万方、维普或 Turnitin/iThenticate 商业全文库，不可替代官方查重报告。"
)

CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
EN_WORD_RE = re.compile(r"[a-z0-9]+")


def _shingles(text: str, cjk_n: int = 5, en_n: int = 5) -> set[str]:
    out: set[str] = set()
    # CJK character n-grams
    cjk_stream = "".join(CJK_RUN_RE.findall(text))
    if len(cjk_stream) >= cjk_n:
        for i in range(len(cjk_stream) - cjk_n + 1):
            out.add("zh:" + cjk_stream[i : i + cjk_n])
    # English word n-grams
    words = EN_WORD_RE.findall(text.lower())
    if len(words) >= en_n:
        for i in range(len(words) - en_n + 1):
            out.add("en:" + " ".join(words[i : i + en_n]))
    return out


def _body_paragraphs(doc: LoadedDocument, min_len: int = 25) -> list[tuple[int, str, set[str]]]:
    items: list[tuple[int, str, set[str]]] = []
    for p in doc.paragraphs:
        if p.section_hint in ("references", "backmatter"):
            continue
        if p.heading_level is not None:
            continue
        txt = re.sub(r"\s+", " ", p.text).strip()
        if len(txt) < min_len:
            continue
        sh = _shingles(txt)
        if len(sh) >= 6:
            items.append((p.index, txt, sh))
    return items


def _containment(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / min(len(a), len(b))


def _jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def _self_matches(doc: LoadedDocument, threshold: float) -> tuple[list[dict[str, Any]], int]:
    paras = _body_paragraphs(doc)
    if len(paras) * (len(paras) - 1) // 2 > MAX_PARAGRAPH_PAIRS:
        raise ValueError("Too many paragraph comparisons")
    best: list[tuple[float, int, int]] = []
    hits = 0
    for i, (_, _, sh_a) in enumerate(paras):
        for j in range(i + 1, len(paras)):
            score = _containment(sh_a, paras[j][2])
            if score < threshold:
                continue
            hits += 1
            # Match the original stable sort by displayed score, then document order.
            candidate = (round(score, 3), -i, -j)
            if len(best) < 30:
                heapq.heappush(best, candidate)
            elif candidate > best[0]:
                heapq.heapreplace(best, candidate)
    matches = []
    for score, neg_i, neg_j in sorted(best, reverse=True):
        idx_a, txt_a, _ = paras[-neg_i]
        idx_b, txt_b, _ = paras[-neg_j]
        matches.append({
            "paragraph_a": idx_a, "paragraph_b": idx_b, "similarity": score,
            "excerpt_a": txt_a[:140], "excerpt_b": txt_b[:140],
        })
    return matches, hits


def audit_self_duplication(doc: LoadedDocument, threshold: float = 0.55) -> list[dict[str, Any]]:
    return _self_matches(doc, threshold)[0]


def compare_two_docs(
    doc_a: LoadedDocument, doc_b: LoadedDocument, para_threshold: float = 0.45
) -> dict[str, Any]:
    paras_a = _body_paragraphs(doc_a)
    paras_b = _body_paragraphs(doc_b)
    all_a: set[str] = set().union(*(s for _, _, s in paras_a)) if paras_a else set()
    all_b: set[str] = set().union(*(s for _, _, s in paras_b)) if paras_b else set()

    doc_overlap_a = (len(all_a & all_b) / len(all_a)) if all_a else 0.0
    doc_overlap_b = (len(all_a & all_b) / len(all_b)) if all_b else 0.0
    doc_jaccard = _jaccard(all_a, all_b)

    matched_passages: list[dict[str, Any]] = []
    for idx_a, txt_a, sh_a in paras_a:
        best_score = 0.0
        best_b = None
        for idx_b, txt_b, sh_b in paras_b:
            score = _containment(sh_a, sh_b)
            if score > best_score:
                best_score = score
                best_b = (idx_b, txt_b)
        if best_b is not None and best_score >= para_threshold:
            matched_passages.append(
                {
                    "paragraph_a": idx_a,
                    "paragraph_b": best_b[0],
                    "similarity": round(best_score, 3),
                    "excerpt_a": txt_a[:140],
                    "excerpt_b": best_b[1][:140],
                }
            )
    matched_passages.sort(key=lambda x: x["similarity"], reverse=True)
    return {
        "file_a": Path(doc_a.path).name,
        "file_b": Path(doc_b.path).name,
        "overlap_pct_of_a": round(doc_overlap_a * 100.0, 2),
        "overlap_pct_of_b": round(doc_overlap_b * 100.0, 2),
        "jaccard_pct": round(doc_jaccard * 100.0, 2),
        "matched_passage_count": len(matched_passages),
        "top_matched_passages": matched_passages[:15],
    }


MAX_DOCUMENTS = 50
MAX_CHARACTERS = 2_000_000
MAX_PARAGRAPHS = 5000
MAX_PARAGRAPH_PAIRS = 2_000_000


def run_similarity_audit(
    target: str, corpus: str | None = None, threshold: float = 0.45
) -> dict[str, Any]:
    target_paths = iter_supported_documents(target)
    if not target_paths:
        raise FileNotFoundError(f"No supported documents found in: {target}")

    paths = [p.resolve() for p in target_paths]
    known = set(paths)
    corpus_paths = [p for p in iter_supported_documents(corpus) if p.resolve() not in known] if corpus else []
    if len(paths) + len(corpus_paths) > MAX_DOCUMENTS:
        raise ValueError("Too many documents")
    characters = paragraphs = 0

    def load_bounded(path: Path) -> LoadedDocument:
        nonlocal characters, paragraphs
        if path.stat().st_size > 64 * 1024 * 1024:
            raise ValueError("Document too large")
        doc = load_document(str(path))
        characters += len(doc.full_text)
        paragraphs += len(doc.paragraphs)
        if characters > MAX_CHARACTERS or paragraphs > MAX_PARAGRAPHS:
            raise ValueError("Similarity character or paragraph budget exceeded")
        return doc

    docs = [load_bounded(p) for p in target_paths]
    corpus_docs = [load_bounded(p) for p in corpus_paths]
    if paragraphs * (paragraphs - 1) // 2 > MAX_PARAGRAPH_PAIRS:
        raise ValueError("Too many paragraph comparisons")
    findings: list[dict[str, str]] = []
    self_dups: dict[str, list[dict[str, Any]]] = {}
    pairwise: list[dict[str, Any]] = []

    self_hits = 0
    for d in docs:
        name = Path(d.path).name
        dups, hits = _self_matches(d, threshold=max(threshold, 0.55))
        self_hits += hits
        self_dups[name] = dups
        for m in dups[:10]:
            findings.append(
                {
                    "severity": "P0" if m["similarity"] >= 0.80 else "P1",
                    "category": "self_duplication",
                    "location": f"{name} P{m['paragraph_a']} <-> P{m['paragraph_b']}",
                    "issue": f"High internal repetition ({m['similarity']*100:.1f}% overlap) between paragraphs",
                    "evidence": m["excerpt_a"],
                    "suggestion": "Rewrite or consolidate duplicated discussion instead of repeating verbatim across chapters.",
                }
            )

    if corpus:
        for d in docs:
            for cdoc in corpus_docs:
                pair = compare_two_docs(d, cdoc, para_threshold=threshold)
                pairwise.append(pair)
                if pair["overlap_pct_of_a"] >= 15.0 or pair["matched_passage_count"] >= 2:
                    findings.append(
                        {
                            "severity": "P0" if pair["overlap_pct_of_a"] >= 20.0 else "P1",
                            "category": "corpus_similarity",
                            "location": f"{pair['file_a']} vs {pair['file_b']}",
                            "issue": f"Local corpus overlap: {pair['overlap_pct_of_a']}% of '{pair['file_a']}' matches '{pair['file_b']}' ({pair['matched_passage_count']} passage(s))",
                            "evidence": pair["top_matched_passages"][0]["excerpt_a"] if pair["top_matched_passages"] else "",
                            "suggestion": "Inspect matched passages side-by-side for unattributed copying or excessive reuse.",
                        }
                    )
    elif len(docs) >= 2:
        for i in range(len(docs)):
            for j in range(i + 1, len(docs)):
                pair = compare_two_docs(docs[i], docs[j], para_threshold=threshold)
                pairwise.append(pair)
                max_ov = max(pair["overlap_pct_of_a"], pair["overlap_pct_of_b"])
                if max_ov >= 15.0 or pair["matched_passage_count"] >= 2:
                    findings.append(
                        {
                            "severity": "P0" if max_ov >= 20.0 else "P1",
                            "category": "peer_group_similarity",
                            "location": f"{pair['file_a']} <-> {pair['file_b']}",
                            "issue": f"High peer-group overlap: {pair['overlap_pct_of_a']}% / {pair['overlap_pct_of_b']}% ({pair['matched_passage_count']} matched passage(s))",
                            "evidence": pair["top_matched_passages"][0]["excerpt_a"] if pair["top_matched_passages"] else "",
                            "suggestion": "Review matched sections for peer copying or shared uncredited boilerplate.",
                        }
                    )

    counts = Counter(f["severity"] for f in findings)
    return {
        "auditor": "audit_similarity",
        "scope_disclaimer": SCOPE_DISCLAIMER,
        "documents_scanned": [d.to_summary() for d in docs],
        "metrics": {
            "documents_count": len(docs),
            "pairs_compared": len(pairwise),
            "self_duplication_hits": self_hits,
            "summary_counts": {"P0": counts["P0"], "P1": counts["P1"], "P2": counts["P2"]},
        },
        "self_duplication": self_dups,
        "pairwise_comparisons": pairwise,
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Local self-duplication & peer-group similarity pre-check (CN + EN).")
    parser.add_argument("target", help="Single manuscript file or folder of manuscripts")
    parser.add_argument("--corpus", help="Optional folder of reference/past theses to compare against")
    parser.add_argument("--threshold", type=float, default=0.45, help="Paragraph overlap threshold (0.0-1.0, default 0.45)")
    parser.add_argument("--json", dest="json_out", help="Write structured JSON report to this path")
    args = parser.parse_args()

    report = run_similarity_audit(args.target, corpus=args.corpus, threshold=args.threshold)
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    c = report["metrics"]["summary_counts"]
    print(
        f"[audit_similarity] docs={report['metrics']['documents_count']}, pairs={report['metrics']['pairs_compared']} -> "
        f"P0={c['P0']}, P1={c['P1']}, P2={c['P2']}"
    )
    print(f"  [Scope] {SCOPE_DISCLAIMER}")
    for f in report["findings"][:20]:
        print(f"  [{f['severity']}] ({f['category']}) {f['location']}: {f['issue']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
