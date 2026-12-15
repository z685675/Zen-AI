#!/usr/bin/env python3
"""Deterministic Bilingual Citation & Anti-Hallucination Auditor (CN + EN).

Supports .docx, .pdf, .tex, .md, .txt manuscripts plus optional .bib files.
Checks numeric (GB/T 7714, IEEE), author-year (APA/Harvard, CN author-year), and LaTeX \\cite{}.
Optional --verify-online queries Crossref & OpenAlex using ONLY public reference metadata
(DOI / title / year / first author), never sending private manuscript body text.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import queue
import threading
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from _doc_loader import LoadedDocument, is_reference_heading, load_document

# Numeric citations: [1], [1,2], [1-3], [1, 3–5]
NUMERIC_CITE_RE = re.compile(r"\[(\d+(?:\s*[-–—,，]\s*\d+)*)\]")
# LaTeX citations: \cite{k1,k2}, \citep[p.1]{k1}, \citet{k1}
LATEX_CITE_RE = re.compile(r"\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{([^}]+)\}")
# Author-year citations (EN & CN)
EN_AUTHOR_YEAR_RE = re.compile(
    r"\(([A-Z][A-Za-z'\-]+(?:\s+(?:&|and)\s+[A-Z][A-Za-z'\-]+|\s+et\s+al\.?)?,?\s*(?:19|20)\d{2}[a-z]?(?:\s*;\s*[A-Z][A-Za-z'\-]+(?:\s+(?:&|and)\s+[A-Z][A-Za-z'\-]+|\s+et\s+al\.?)?,?\s*(?:19|20)\d{2}[a-z]?)*)\)"
)
ZH_AUTHOR_YEAR_RE = re.compile(
    r"[（(]([\u4e00-\u9fff]{2,4}(?:等|和[\u4e00-\u9fff]{2,4}|与[\u4e00-\u9fff]{2,4}|、[\u4e00-\u9fff]{2,4})?\s*[,，]\s*(?:19|20)\d{2}[a-z]?(?:\s*[;；]\s*[\u4e00-\u9fff]{2,4}(?:等|和[\u4e00-\u9fff]{2,4}|与[\u4e00-\u9fff]{2,4})?\s*[,，]\s*(?:19|20)\d{2}[a-z]?)*)[）)]"
)

DOI_RE = re.compile(r"\b(10\.\d{4,9}/[-._;()/:A-Za-z0-9]+)\b")
YEAR_RE = re.compile(r"\b((?:19|20)\d{2})[a-z]?\b")
GB_TYPE_RE = re.compile(r"\[(?:J|M|D|C|R|S|P|N|G|DB|CP|EB)(?:/(?:OL|MT|DK|CD))?\]")


@dataclass
class RefEntry:
    index: int
    raw: str
    number: Optional[int] = None
    bib_key: str = ""
    first_author: str = ""
    year: str = ""
    title: str = ""
    doi: str = ""


def _finding(
    severity: str, category: str, location: str, issue: str, evidence: str, suggestion: str
) -> dict[str, str]:
    return {
        "severity": severity,
        "category": category,
        "location": location,
        "issue": issue,
        "evidence": evidence[:260],
        "suggestion": suggestion,
    }


def _norm_text(s: str) -> str:
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]+", "", s.lower())


def _expand_numeric_group(expr: str) -> list[int]:
    out: list[int] = []
    for part in re.split(r"[,，]", expr):
        part = part.strip()
        if not part:
            continue
        rm = re.fullmatch(r"(\d+)\s*[-–—]\s*(\d+)", part)
        if rm:
            a, b = int(rm.group(1)), int(rm.group(2))
            if 0 < a <= b and b - a <= 50:
                out.extend(range(a, b + 1))
        elif part.isdigit():
            val = int(part)
            if 0 < val <= 2000:
                out.append(val)
    return out


def _extract_first_author(raw: str) -> str:
    cleaned = re.sub(r"^\s*(?:\[\d+\]|\d+[.)])\s*", "", raw).strip()
    # Chinese author first
    zm = re.match(r"^([\u4e00-\u9fff]{2,4})", cleaned)
    if zm:
        return zm.group(1)
    # English surname before comma or space
    em = re.match(r"^([A-Za-z][A-Za-z'\-]+)", cleaned)
    if em:
        return em.group(1).lower()
    return ""


def _extract_title_guess(raw: str) -> str:
    cleaned = re.sub(r"^\s*(?:\[\d+\]|\d+[.)])\s*", "", raw).strip()
    # GB/T 7714 pattern: Author. Title[J]. Journal...
    gm = re.search(r"[.。]\s*([^.。\n]{6,220}?)\s*\[(?:J|M|D|C|R|S|P|N|EB)(?:/OL)?\]", cleaned)
    if gm:
        return gm.group(1).strip()
    # APA pattern: Author (2023). Title. Journal...
    am = re.search(r"\(\s*(?:19|20)\d{2}[a-z]?\s*\)\.\s*([^.?\n]{6,220}?)[.?]", cleaned)
    if am:
        return am.group(1).strip()
    # Quoted title (IEEE): "Title,"
    qm = re.search(r'["“]([^"”]{6,220})["”]', cleaned)
    if qm:
        return qm.group(1).strip().rstrip(",.")
    # Fallback: second dot-separated segment
    segs = [s.strip() for s in re.split(r"[.。]", cleaned) if len(s.strip()) >= 8]
    if len(segs) >= 2:
        return segs[1][:200]
    return ""


def _parse_bib_file(bib_path: Path) -> list[RefEntry]:
    raw = bib_path.read_text(encoding="utf-8", errors="replace")
    entries: list[RefEntry] = []
    idx = 0
    for m in re.finditer(r"@\w+\s*\{\s*([^,\s]+)\s*,([\s\S]*?)\n\}", raw):
        idx += 1
        key = m.group(1).strip()
        body = m.group(2)

        def _field(name: str) -> str:
            fm = re.search(rf"\b{name}\s*=\s*(?:\{{([^}}]*)\}}|\"([^\"]*)\"|(\d+))", body, re.IGNORECASE)
            if not fm:
                return ""
            return (fm.group(1) or fm.group(2) or fm.group(3) or "").strip()

        author_raw = _field("author")
        first_author = ""
        if author_raw:
            first_part = author_raw.split(" and ")[0].strip()
            if "," in first_part:
                first_author = first_part.split(",")[0].strip().lower()
            else:
                toks = first_part.split()
                first_author = toks[-1].lower() if toks else ""

        entries.append(
            RefEntry(
                index=idx,
                raw=m.group(0)[:300],
                number=idx,
                bib_key=key,
                first_author=first_author,
                year=_field("year"),
                title=re.sub(r"[{}]", "", _field("title")).strip(),
                doi=_field("doi").replace("https://doi.org/", "").replace("http://dx.doi.org/", "").strip(),
            )
        )
    return entries


def _parse_reference_paragraphs(doc: LoadedDocument) -> list[RefEntry]:
    ref_lines: list[str] = []
    for p in doc.paragraphs:
        if p.section_hint != "references":
            continue
        t = p.text.strip()
        if is_reference_heading(t):
            continue
        for line in t.splitlines():
            line = line.strip()
            if len(line) >= 12:
                ref_lines.append(line)

    entries: list[RefEntry] = []
    for i, line in enumerate(ref_lines, start=1):
        nm = re.match(r"^(?:\[(\d+)\]|(\d+)[.)])\s+", line)
        num = int(nm.group(1) or nm.group(2)) if nm else None
        dm = DOI_RE.search(line)
        ym = YEAR_RE.search(line)
        entries.append(
            RefEntry(
                index=i,
                raw=line,
                number=num,
                first_author=_extract_first_author(line),
                year=ym.group(1) if ym else "",
                title=_extract_title_guess(line),
                doi=dm.group(1).rstrip(".,;)") if dm else "",
            )
        )
    return entries


def _fetch_json(url: str, timeout: float = 8.0) -> Optional[dict[str, Any]]:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "ZenAI-ThesisAudit/1.0 (mailto:audit@zen-ai.local)", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            return json.loads(resp.read(1024 * 1024).decode("utf-8", errors="replace"))
    except Exception:
        return None


def _title_similarity(a: str, b: str) -> float:
    na, nb = _norm_text(a), _norm_text(b)
    if not na or not nb:
        return 0.0
    if na in nb or nb in na:
        return min(len(na), len(nb)) / max(len(na), len(nb))
    set_a = {na[i : i + 4] for i in range(max(1, len(na) - 3))}
    set_b = {nb[i : i + 4] for i in range(max(1, len(nb) - 3))}
    if not set_a or not set_b:
        return 0.0
    return len(set_a & set_b) / len(set_a | set_b)


def _verify_online_entry(ref: RefEntry, timeout: float = 8.0) -> dict[str, Any]:
    """Verify a single reference using ONLY public DOI or title against Crossref/OpenAlex."""
    if ref.doi:
        url = f"https://api.crossref.org/works/{urllib.parse.quote(ref.doi, safe='')}"
        data = _fetch_json(url, timeout)
        if data is None:
            return {"status": "unverified_or_missing_doi", "source": "crossref", "doi": ref.doi}
        msg = data.get("message") or {}
        cr_title = (msg.get("title") or [""])[0]
        cr_year = ""
        for k in ("published-print", "published-online", "issued", "created"):
            parts = (msg.get(k) or {}).get("date-parts") or []
            if parts and parts[0]:
                cr_year = str(parts[0][0])
                break
        mismatches = []
        if ref.title and cr_title and _title_similarity(ref.title, cr_title) < 0.45:
            mismatches.append(f"title mismatch (paper='{ref.title[:60]}' vs DOI='{cr_title[:60]}')")
        if ref.year and cr_year and abs(int(ref.year) - int(cr_year)) > 1:
            mismatches.append(f"year mismatch (paper={ref.year} vs DOI={cr_year})")
        if mismatches:
            return {"status": "metadata_conflict", "source": "crossref", "details": "; ".join(mismatches)}
        return {"status": "verified", "source": "crossref", "matched_title": cr_title[:120], "matched_year": cr_year}

    if ref.title and len(ref.title) >= 12:
        q = urllib.parse.quote(ref.title[:160])
        oa = _fetch_json(f"https://api.openalex.org/works?search={q}&per-page=3", timeout)
        if oa is None:
            return {"status": "network_unavailable", "source": "openalex"}
        results = oa.get("results") or []
        best_sim = 0.0
        best_item = None
        for item in results:
            t = item.get("title") or ""
            sim = _title_similarity(ref.title, t)
            if sim > best_sim:
                best_sim = sim
                best_item = item
        if best_item and best_sim >= 0.60:
            oa_year = str(best_item.get("publication_year") or "")
            if ref.year and oa_year and abs(int(ref.year) - int(oa_year)) > 1:
                return {
                    "status": "metadata_conflict",
                    "source": "openalex",
                    "details": f"year mismatch (paper={ref.year} vs OpenAlex={oa_year})",
                }
            return {
                "status": "verified",
                "source": "openalex",
                "matched_title": (best_item.get("title") or "")[:120],
                "matched_year": oa_year,
            }
        return {"status": "not_found", "source": "openalex", "best_similarity": round(best_sim, 2)}

    return {"status": "insufficient_metadata", "source": "none"}


def audit_citations(
    doc: LoadedDocument,
    bib_path: Optional[Path] = None,
    style: str = "auto",
    verify_online: bool = False,
    max_online: int = 30,
    online_budget: float = 45.0,
) -> dict[str, Any]:
    if type(max_online) is not int or not 1 <= max_online <= 100:
        raise ValueError("max_online must be between 1 and 100")
    if not 0 < online_budget <= 45:
        raise ValueError("Invalid verification time budget")
    findings: list[dict[str, str]] = []
    body_paras = [p for p in doc.paragraphs if p.section_hint not in ("references",)]
    body_text = "\n".join(p.text for p in body_paras)

    refs = _parse_bib_file(bib_path) if bib_path else _parse_reference_paragraphs(doc)

    # Extract in-text citations
    latex_keys: list[str] = []
    for m in LATEX_CITE_RE.finditer(body_text):
        for k in m.group(1).split(","):
            ks = k.strip()
            if ks:
                latex_keys.append(ks)

    numeric_cites_order: list[int] = []
    for m in NUMERIC_CITE_RE.finditer(body_text):
        numeric_cites_order.extend(_expand_numeric_group(m.group(1)))

    author_year_cites: list[tuple[str, str, str]] = []  # (author_norm, year, raw)
    for m in EN_AUTHOR_YEAR_RE.finditer(body_text):
        for seg in m.group(1).split(";"):
            seg = seg.strip()
            ym = YEAR_RE.search(seg)
            am = re.match(r"^([A-Za-z][A-Za-z'\-]+)", seg)
            if ym and am:
                author_year_cites.append((am.group(1).lower(), ym.group(1), seg))
    for m in ZH_AUTHOR_YEAR_RE.finditer(body_text):
        for seg in re.split(r"[;；]", m.group(1)):
            seg = seg.strip()
            ym = YEAR_RE.search(seg)
            am = re.match(r"^([\u4e00-\u9fff]{2,4})", seg)
            if ym and am:
                author_year_cites.append((am.group(1).rstrip("等"), ym.group(1), seg))

    detected_style = style
    if detected_style == "auto":
        if bib_path or latex_keys:
            detected_style = "latex"
        elif len(numeric_cites_order) >= len(author_year_cites):
            detected_style = "gb7714" if doc.language in ("zh", "bilingual") else "ieee"
        else:
            detected_style = "apa"

    if not refs:
        findings.append(
            _finding(
                "P1",
                "references_missing",
                "References section",
                "No reference list entries detected (add '参考文献' / 'References' heading or pass --bib)",
                f"In-text citations detected: numeric={len(numeric_cites_order)}, author_year={len(author_year_cites)}, latex={len(latex_keys)}",
                "Ensure the bibliography starts with a standard '参考文献' or 'References' heading.",
            )
        )

    # 1. Duplicate reference detection (by DOI or normalized title)
    seen_doi: dict[str, int] = {}
    seen_title: dict[str, int] = {}
    for ref in refs:
        if ref.doi:
            d = ref.doi.lower()
            if d in seen_doi:
                findings.append(
                    _finding(
                        "P1",
                        "duplicate_reference",
                        f"Ref #{ref.number or ref.index}",
                        f"Duplicate DOI with Ref #{seen_doi[d]}: {ref.doi}",
                        ref.raw[:140],
                        "Remove the duplicate bibliography entry and merge in-text citations.",
                    )
                )
            else:
                seen_doi[d] = ref.number or ref.index
        if ref.title:
            nt = _norm_text(ref.title)
            min_title_len = 6 if re.search(r"[\u4e00-\u9fff]", nt) else 14
            if len(nt) >= min_title_len:
                if nt in seen_title:
                    findings.append(
                        _finding(
                            "P1",
                            "duplicate_reference",
                            f"Ref #{ref.number or ref.index}",
                            f"Duplicate reference title with Ref #{seen_title[nt]}",
                            ref.title[:140],
                            "Merge duplicate entries and re-verify in-text citation numbers.",
                        )
                    )
                else:
                    seen_title[nt] = ref.number or ref.index

    # 2. A missing bibliography cannot establish individual missing citations.
    if refs and detected_style == "latex":
        bib_keys = {r.bib_key for r in refs if r.bib_key}
        cited_keys = set(latex_keys)
        for missing_k in sorted(cited_keys - bib_keys):
            findings.append(
                _finding(
                    "P1",
                    "missing_reference",
                    f"\\cite{{{missing_k}}}",
                    f"Citation key '{missing_k}' is cited in text but missing from .bib",
                    missing_k,
                    "Add the missing BibTeX entry or fix the citation key typo.",
                )
            )
        for uncited_k in sorted(bib_keys - cited_keys):
            findings.append(
                _finding(
                    "P1",
                    "uncited_reference",
                    f"BibTeX @{uncited_k}",
                    f"BibTeX entry '{uncited_k}' is never cited in the manuscript",
                    uncited_k,
                    "Either cite it in the text or remove it from the bibliography.",
                )
            )
    elif refs and detected_style in ("gb7714", "ieee"):
        ref_nums = {r.number if r.number is not None else r.index for r in refs}
        cited_nums = set(numeric_cites_order)
        # Missing in references
        for n in sorted(cited_nums - ref_nums):
            findings.append(
                _finding(
                    "P1",
                    "missing_reference",
                    f"[{n}]",
                    f"In-text citation [{n}] does not exist in the reference list",
                    f"Max reference number available: {max(ref_nums) if ref_nums else 0}",
                    f"Add reference [{n}] or correct the in-text citation number.",
                )
            )
        # Uncited in body
        for n in sorted(ref_nums - cited_nums):
            ref_obj = next((r for r in refs if (r.number or r.index) == n), None)
            findings.append(
                _finding(
                    "P1",
                    "uncited_reference",
                    f"Ref [{n}]",
                    f"Reference [{n}] is listed in the bibliography but never cited in the text",
                    ref_obj.raw[:140] if ref_obj else f"[{n}]",
                    "Cite this reference in the appropriate section or remove unused entry.",
                )
            )
        # Sequential first-appearance order check
        seen_order: list[int] = []
        for n in numeric_cites_order:
            if n not in seen_order:
                seen_order.append(n)
        max_so_far = 0
        out_of_order: list[str] = []
        for n in seen_order:
            if n < max_so_far:
                out_of_order.append(f"[{n}] after [{max_so_far}]")
            else:
                max_so_far = n
        if out_of_order:
            findings.append(
                _finding(
                    "P2",
                    "citation_order",
                    "In-text numeric order",
                    "First-appearance numeric citations are out of sequential order (violates GB/T 7714 / IEEE order)",
                    "; ".join(out_of_order[:6]),
                    "Reorder bibliography entries strictly by first appearance in the main text.",
                )
            )
    elif refs and detected_style == "apa":
        ref_pairs = {(r.first_author, r.year) for r in refs if r.first_author and r.year}
        cited_pairs = {(a, y) for a, y, _ in author_year_cites}
        for a, y, raw_c in author_year_cites:
            if (a, y) not in ref_pairs:
                findings.append(
                    _finding(
                        "P1",
                        "missing_reference",
                        f"({raw_c})",
                        f"In-text author-year citation '({raw_c})' has no matching entry in References",
                        f"Looked for author='{a}', year='{y}'",
                        "Add the missing entry to References or check author surname spelling/year.",
                    )
                )
        for r in refs:
            if r.first_author and r.year and (r.first_author, r.year) not in cited_pairs:
                findings.append(
                    _finding(
                        "P1",
                        "uncited_reference",
                        f"Ref #{r.index} ({r.first_author}, {r.year})",
                        f"Reference ({r.first_author}, {r.year}) is never cited in the body text",
                        r.raw[:140],
                        "Cite this work in the text or delete unused reference.",
                    )
                )
        # Alphabetical order check for English APA references
        en_authors = [r.first_author for r in refs if r.first_author and re.fullmatch(r"[a-z'\-]+", r.first_author)]
        if len(en_authors) >= 3 and en_authors != sorted(en_authors):
            findings.append(
                _finding(
                    "P2",
                    "reference_sorting",
                    "References list",
                    "English APA references are not strictly sorted alphabetically by first author surname",
                    f"Order starts: {en_authors[:10]}",
                    "Sort the APA reference list alphabetically A–Z by first author surname.",
                )
            )

    # 3. Reference formatting rules (GB/T 7714 vs APA/IEEE)
    missing_type_code: list[str] = []
    missing_year: list[str] = []
    for r in refs:
        if not r.year:
            missing_year.append(f"#{r.number or r.index}")
        if detected_style == "gb7714" and not GB_TYPE_RE.search(r.raw):
            missing_type_code.append(f"[{r.number or r.index}]")
        if re.search(r"\bet\s+al\b(?!\.)", r.raw):
            findings.append(
                _finding(
                    "P2",
                    "reference_format",
                    f"Ref #{r.number or r.index}",
                    "Missing period after 'et al' (should be 'et al.')",
                    r.raw[:140],
                    "Change 'et al' to 'et al.'.",
                )
            )

    if missing_type_code:
        findings.append(
            _finding(
                "P2",
                "gb7714_format",
                f"{len(missing_type_code)} reference(s)",
                "GB/T 7714 document type identifier ([J]/[M]/[D]/[C]/[EB/OL]) missing",
                ", ".join(missing_type_code[:12]),
                "Add standard GB/T 7714-2015 document type markers such as [J] or [M].",
            )
        )
    if missing_year:
        findings.append(
            _finding(
                "P1",
                "reference_format",
                f"{len(missing_year)} reference(s)",
                "Publication year missing in bibliography entry",
                ", ".join(missing_year[:12]),
                "Include a valid 4-digit publication year for every reference.",
            )
        )

    # 4. Optional online anti-hallucination verification (public metadata only)
    online_results: list[dict[str, Any]] = []
    scope: set[str] = set()
    expired = False
    if verify_online and refs:
        deadline = time.monotonic() + online_budget
        for r in sorted(refs, key=lambda entry: not entry.doi)[:max_online]:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                expired = True
                break
            if r.doi:
                scope.add("Crossref: DOI")
            elif len(r.title or "") >= 12:
                scope.add("OpenAlex: reference title (up to 160 characters)")
            # Socket timeouts alone do not bound DNS or slow trickling responses.
            result: queue.Queue = queue.Queue(maxsize=1)
            def verify(entry: RefEntry, output: queue.Queue, timeout: float) -> None:
                try:
                    output.put(_verify_online_entry(entry, timeout))
                except Exception:
                    output.put({"status": "network_unavailable"})
            threading.Thread(target=verify, args=(r, result, min(8.0, remaining)), daemon=True).start()
            try:
                vres = result.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                expired = True
                break
            online_results.append({"ref": r.number or r.index, "title": r.title[:80], "doi": r.doi, **vres})
            st = vres.get("status")
            if st == "metadata_conflict":
                findings.append(
                    _finding(
                        "P0",
                        "citation_hallucination_risk",
                        f"Ref #{r.number or r.index}",
                        f"Citation metadata conflict against {vres.get('source')}: {vres.get('details')}",
                        r.raw[:180],
                        "Verify original source immediately; mismatch often indicates chimeric/AI-hallucinated citation or wrong DOI.",
                    )
                )
            elif st in ("not_found", "unverified_or_missing_doi"):
                findings.append(
                    _finding(
                        "P0" if st == "unverified_or_missing_doi" else "P1",
                        "citation_unverified",
                        f"Ref #{r.number or r.index}",
                        f"Reference could not be verified on {vres.get('source')} ({st})",
                        r.raw[:180],
                        "Confirm manually against CNKI/publisher website (Chinese-only journals may not be indexed in Crossref/OpenAlex).",
                    )
                )

    counts = Counter(f["severity"] for f in findings)
    return {
        "auditor": "audit_citations",
        "document": doc.to_summary(),
        "metrics": {
            "detected_style": detected_style,
            "references_parsed": len(refs),
            "numeric_citations_count": len(numeric_cites_order),
            "author_year_citations_count": len(author_year_cites),
            "latex_citations_count": len(latex_keys),
            "online_verified_checked": len(online_results),
            "summary_counts": {"P0": counts["P0"], "P1": counts["P1"], "P2": counts["P2"]},
        },
        "online_metadata_scope": sorted(scope),
        "online_budget_expired": expired,
        "online_verification": online_results,
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit CN/EN citations and bibliography consistency.")
    parser.add_argument("paper", help="Path to manuscript (.docx, .pdf, .tex, .md, .txt)")
    parser.add_argument("--bib", help="Optional external .bib file path")
    parser.add_argument("--style", choices=["auto", "gb7714", "ieee", "apa", "latex"], default="auto")
    parser.add_argument("--verify-online", action="store_true", help="Verify public DOI/title metadata via Crossref/OpenAlex")
    parser.add_argument("--max-online", type=int, choices=range(1, 101), metavar="1..100", default=30, help="Max references to verify online (default 30)")
    parser.add_argument("--json", dest="json_out", help="Write structured JSON report to this path")
    args = parser.parse_args()

    doc = load_document(args.paper)
    bib_path = Path(args.bib) if args.bib else None
    report = audit_citations(doc, bib_path=bib_path, style=args.style, verify_online=args.verify_online, max_online=args.max_online)

    if args.verify_online:
        print("Online metadata:", report["online_metadata_scope"], "budget expired:", report["online_budget_expired"])
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    c = report["metrics"]["summary_counts"]
    print(
        f"[audit_citations] {Path(doc.path).name} (style={report['metrics']['detected_style']}, refs={report['metrics']['references_parsed']}) -> "
        f"P0={c['P0']}, P1={c['P1']}, P2={c['P2']}"
    )
    for f in report["findings"][:20]:
        print(f"  [{f['severity']}] ({f['category']}) {f['location']}: {f['issue']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
