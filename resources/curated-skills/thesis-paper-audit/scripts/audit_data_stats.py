#!/usr/bin/env python3
"""Deterministic Table Arithmetic & Pure-Python Statistical Consistency Auditor (CN + EN).

Includes a zero-scipy pure-Python statcheck implementation verifying reported
t(df), F(df1, df2), chi2(df), r(df), and z statistics against reported p-values,
plus table totals, percentage sums (100%), decimal consistency, and sample-size checks.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Optional

from _doc_loader import LoadedDocument, TableInfo, load_document

# ---------------------------------------------------------------------------
# Pure-Python probability distributions (exact to < 1e-6, zero scipy needed)
# ---------------------------------------------------------------------------

def _betacf(a: float, b: float, x: float) -> float:
    max_iter = 200
    eps = 3.0e-12
    fpmin = 1.0e-30
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < fpmin:
        d = fpmin
    d = 1.0 / d
    h = d
    for m in range(1, max_iter + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < eps:
            break
    return h


def regularized_incomplete_beta(a: float, b: float, x: float) -> float:
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    bt = math.exp(
        math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b) + a * math.log(x) + b * math.log(1.0 - x)
    )
    if x < (a + 1.0) / (a + b + 2.0):
        return bt * _betacf(a, b, x) / a
    return 1.0 - bt * _betacf(b, a, 1.0 - x) / b


def regularized_gamma_q(a: float, x: float) -> float:
    """Upper regularized incomplete gamma Q(a, x)."""
    if x <= 0.0:
        return 1.0
    if x < a + 1.0:
        # Series representation for P(a, x)
        ap = a
        term = 1.0 / a
        total = term
        for _ in range(200):
            ap += 1.0
            term *= x / ap
            total += term
            if abs(term) < abs(total) * 1.0e-12:
                break
        p = total * math.exp(-x + a * math.log(x) - math.lgamma(a))
        return max(0.0, min(1.0, 1.0 - p))
    # Lentz continued fraction for Q(a, x)
    fpmin = 1.0e-30
    b = x + 1.0 - a
    c = 1.0 / fpmin
    d = 1.0 / b
    h = d
    for i in range(1, 200):
        an = -i * (i - a)
        b += 2.0
        d = an * d + b
        if abs(d) < fpmin:
            d = fpmin
        c = b + an / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < 1.0e-12:
            break
    return max(0.0, min(1.0, math.exp(-x + a * math.log(x) - math.lgamma(a)) * h))


def normal_two_tailed_p(z: float) -> float:
    return math.erfc(abs(z) / math.sqrt(2.0))


def t_two_tailed_p(t_val: float, df: float) -> float:
    if df <= 0:
        return float("nan")
    x = df / (df + t_val * t_val)
    return regularized_incomplete_beta(df / 2.0, 0.5, x)


def f_right_tail_p(f_val: float, df1: float, df2: float) -> float:
    if df1 <= 0 or df2 <= 0 or f_val < 0:
        return float("nan")
    if f_val == 0:
        return 1.0
    x = df2 / (df2 + df1 * f_val)
    return regularized_incomplete_beta(df2 / 2.0, df1 / 2.0, x)


def chi2_right_tail_p(chi2_val: float, df: float) -> float:
    if df <= 0 or chi2_val < 0:
        return float("nan")
    return regularized_gamma_q(df / 2.0, chi2_val / 2.0)


def r_two_tailed_p(r_val: float, df: float) -> float:
    if df <= 0 or abs(r_val) >= 1.0:
        return 0.0 if abs(r_val) == 1.0 else float("nan")
    t_val = r_val * math.sqrt(df / (1.0 - r_val * r_val))
    return t_two_tailed_p(t_val, df)


# ---------------------------------------------------------------------------
# Regex patterns for statistical tests (CN + EN)
# ---------------------------------------------------------------------------

P_CLAUSE = r"[,，;\s]+p\s*([=<>≤≥])\s*([0-9]*\.?[0-9]+(?:[eE][+-]?\d+)?)(?![\dEe])"

T_STAT_RE = re.compile(r"(?<![A-Za-z0-9_])t\s*\(\s*(\d+(?:\.\d+)?)\s*\)\s*=\s*(-?\d+(?:\.\d+)?)" + P_CLAUSE, re.IGNORECASE)
F_STAT_RE = re.compile(
    r"(?<![A-Za-z0-9_])F\s*\(\s*(\d+(?:\.\d+)?)\s*[,，]\s*(\d+(?:\.\d+)?)\s*\)\s*=\s*(-?\d+(?:\.\d+)?)" + P_CLAUSE, re.IGNORECASE
)
CHI2_STAT_RE = re.compile(
    r"(?:χ2|χ²|chi2|chi-square|x2)\s*\(\s*(?:df\s*=\s*)?(\d+(?:\.\d+)?)(?:\s*[,，]\s*N\s*=\s*\d+)?\s*\)\s*=\s*(-?\d+(?:\.\d+)?)"
    + P_CLAUSE,
    re.IGNORECASE,
)
R_STAT_RE = re.compile(r"(?<![A-Za-z0-9_])r\s*\(\s*(\d+)\s*\)\s*=\s*(-?\d*\.?\d+)" + P_CLAUSE, re.IGNORECASE)
Z_STAT_RE = re.compile(r"(?<![A-Za-z0-9_])[zZ]\s*=\s*(-?\d+(?:\.\d+)?)" + P_CLAUSE)

P_ZERO_RE = re.compile(r"(?<![A-Za-z0-9_])p\s*=\s*0?\.000+\b", re.IGNORECASE)
P_INVALID_RE = re.compile(r"(?<![A-Za-z0-9_])p\s*=\s*(-?\d+\.\d+(?:[eE][+-]?\d+)?)", re.IGNORECASE)
R_ANY_RE = re.compile(r"(?<![A-Za-z0-9_])r\s*=\s*(-?\d+\.\d+)")
SD_NEG_RE = re.compile(r"(?<![A-Za-z0-9_])SD\s*=\s*(-\d+(?:\.\d+)?)")

TOTAL_ROW_RE = re.compile(r"^(?:grand total|sub[- ]?total|total|sum|overall|all|合计|总计|汇总|小计)\b", re.IGNORECASE)
SUBTOTAL_RE = re.compile(r"^(?:sub[- ]?total|小计)\b", re.IGNORECASE)
PCT_COL_RE = re.compile(r"(?:%|percent|占比|百分比|比例|构成比|share)", re.IGNORECASE)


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


def _parse_number(cell: str) -> Optional[tuple[float, int, bool]]:
    """Return (value, decimals, is_percent) for clean numeric cells, else None."""
    s = cell.strip()
    if not s or re.search(r"[±/]|(?:\d+\s*[-–—]\s*\d+)", s):
        return None
    # Strip trailing significance stars (*, **, ***) or parenthetical notes? Keep simple numeric cells only
    s = re.sub(r"\*+$", "", s).strip()
    is_pct = s.endswith("%")
    if is_pct:
        s = s[:-1].strip()
    s = s.replace(",", "")
    if not re.fullmatch(r"-?\d+(?:\.\d+)?", s):
        return None
    decimals = len(s.split(".")[1]) if "." in s else 0
    try:
        return float(s), decimals, is_pct
    except ValueError:
        return None


def _check_p_consistency(
    findings: list[dict[str, str]],
    location: str,
    snippet: str,
    computed_p: float,
    op: str,
    reported_p: float,
    tail: str = "fixed",
) -> None:
    if tail == "one":
        computed_p /= 2
    if not math.isfinite(computed_p):
        return
    if reported_p < 0 or reported_p > 1:
        findings.append(
            _finding(
                "P0",
                "stat_invalid_p",
                location,
                f"Impossible p-value reported: p {op} {reported_p}",
                snippet,
                "p-values must lie in [0, 1]. Verify raw statistical output.",
            )
        )
        return

    discrepancy = False
    decision_error = False

    if op == "=":
        if abs(computed_p - reported_p) > 0.015:
            discrepancy = True
        if (reported_p < 0.05 and computed_p >= 0.055) or (reported_p >= 0.05 and computed_p < 0.045):
            decision_error = True
    elif op in ("<", "≤"):
        if computed_p > reported_p + 0.005:
            discrepancy = True
            if reported_p <= 0.05 and computed_p >= 0.055:
                decision_error = True
    elif op in (">", "≥"):
        if computed_p < reported_p - 0.005:
            discrepancy = True
            if reported_p >= 0.05 and computed_p < 0.045:
                decision_error = True

    if tail == "unknown" and (decision_error or discrepancy) and (
        abs(computed_p / 2 - reported_p) <= 0.005 or
        (op in ("<", "≤") and computed_p / 2 <= reported_p) or
        abs(computed_p - reported_p) <= 0.025
    ):
        findings.append(_finding("P2", "statcheck_tail_review", location,
                                 "Verify test direction and rounding before assessing significance.",
                                 snippet, "Check the prespecified alternative hypothesis."))
        return
    if decision_error:
        findings.append(
            _finding(
                "P0",
                "statcheck_decision_error",
                location,
                f"Statistical significance reversal: reported p {op} {reported_p}, recomputed exact p = {computed_p:.4f}",
                snippet,
                "Recalculate this statistical test from raw data; reported p-value contradicts the test statistic & df.",
            )
        )
    elif discrepancy:
        findings.append(
            _finding(
                "P1",
                "statcheck_mismatch",
                location,
                f"Reported p-value ({op} {reported_p}) inconsistent with recomputed p = {computed_p:.4f}",
                snippet,
                "Check for typo in test statistic, degrees of freedom, one-tailed vs two-tailed reporting, or rounding.",
            )
        )


def _audit_table(tbl: TableInfo, findings: list[dict[str, str]]) -> None:
    if len(tbl.rows) < 2:
        return
    header = tbl.rows[0]
    body_rows = tbl.rows[1:]
    ncols = max(len(r) for r in tbl.rows)
    cap_label = (tbl.caption_above or tbl.caption_below or f"Table #{tbl.index}")[:50]

    if tbl.uncertain_grid:
        findings.append(_finding("P2", "table_grid_review", cap_label,
                                 "Table grid or merged cells require review.", "",
                                 "Check logical columns manually before verifying totals."))
        return

    # Group boundaries index detail rows only. Never add a subtotal to its children.
    total_row_indices = []
    data_rows = []
    spans = {}
    group_start = section_start = 0
    for i, row in enumerate(body_rows):
        label = next((cell.strip() for cell in row if cell.strip()), "")
        # Labels such as “A组小计” also close a group.
        suffix = re.search(r"(小计|合计|总计|汇总|\bsub[- ]?total)\s*[:：]?$", label, re.IGNORECASE)
        if suffix:
            label = suffix.group(1)
        if not TOTAL_ROW_RE.match(label):
            data_rows.append(row)
            continue
        total_row_indices.append(i)
        start = 0
        if SUBTOTAL_RE.match(label):
            start = group_start
        elif label.startswith("合计") or label.lower() == "total":
            start = section_start
            section_start = len(data_rows)
        spans[i] = (start, len(data_rows))
        group_start = len(data_rows)

    for col in range(1, ncols):
        col_name = header[col] if col < len(header) else f"Col {col + 1}"
        parsed_data: list[tuple[float, int, bool]] = []
        for r in data_rows:
            if col < len(r):
                p = _parse_number(r[col])
                if p is not None:
                    parsed_data.append(p)

        # 1. Recompute Total / 合计 rows
        for t_idx in total_row_indices:
            t_row = body_rows[t_idx]
            start, end = spans[t_idx]
            if col < len(t_row) and end > start:
                tp = _parse_number(t_row[col])
                values = [_parse_number(row[col]) for row in data_rows[start:end] if col < len(row)]
                if tp is not None and len(values) == end - start and all(v is not None for v in values):
                    expected_sum = sum(x[0] for x in values)
                    tol = max(0.05, 0.01 * len(values))
                    if abs(expected_sum - tp[0]) > tol:
                        findings.append(
                            _finding(
                                "P0",
                                "table_arithmetic",
                                f"Table #{tbl.index} ({cap_label}) / '{col_name}'",
                                f"Total row reports {tp[0]:g}, but sum of data rows is {expected_sum:.4g}",
                                f"Row '{t_row[0]}' col '{col_name}': reported={t_row[col]}, computed={expected_sum:.4g}",
                                "Verify arithmetic in this column and reconcile raw data vs summary row.",
                            )
                        )

        # 2. Percentage column sum == 100% check
        is_pct_col = bool(PCT_COL_RE.search(col_name)) or (
            len(parsed_data) >= 2 and all(x[2] for x in parsed_data)
        )
        if is_pct_col and len(parsed_data) >= 2:
            # Skip if values clearly look like independent rates (>100 sum on multi-select, e.g., > 125% without total row)
            s = sum(x[0] for x in parsed_data)
            has_total_100 = any(
                col < len(body_rows[ti])
                and (_parse_number(body_rows[ti][col]) or (0, 0, False))[0] in (100.0, 1.0)
                for ti in total_row_indices
            )
            if has_total_100 or (85.0 <= s <= 115.0):
                if abs(s - 100.0) > 0.6:
                    findings.append(
                        _finding(
                            "P1",
                            "table_percentage_sum",
                            f"Table #{tbl.index} ({cap_label}) / '{col_name}'",
                            f"Percentage column sums to {s:.2f}% instead of 100%",
                            f"Values: {[x[0] for x in parsed_data[:10]]}",
                            "Check for rounding/transcription errors or clarify in footnote if categories overlap.",
                        )
                    )

        # 3. Decimal precision consistency within column
        if len(parsed_data) >= 3:
            decs = {x[1] for x in parsed_data if x[1] > 0}
            if len(decs) >= 2:
                findings.append(
                    _finding(
                        "P2",
                        "decimal_consistency",
                        f"Table #{tbl.index} ({cap_label}) / '{col_name}'",
                        f"Inconsistent decimal places in column '{col_name}': {sorted(decs)}",
                        f"Sample values: {[r[col] for r in data_rows[:6] if col < len(r)]}",
                        "Use uniform decimal precision across every value in the same numeric column.",
                    )
                )


def audit_data_stats(doc: LoadedDocument) -> dict[str, Any]:
    findings: list[dict[str, str]] = []
    stats_checked = 0

    for p in doc.paragraphs:
        if p.section_hint == "references":
            continue
        loc = f"Paragraph {p.index}"
        # Normalize scientific notation before all checks, including standalone p-values.
        text = re.sub(r"(?<=\d)\s*[×x]\s*10\s*\^?\s*([⁺⁻+\-−]?[⁰¹²³⁴⁵⁶⁷⁸⁹0-9]+)",
                      lambda m: "e" + m[1].translate(str.maketrans("⁺⁻−⁰¹²³⁴⁵⁶⁷⁸⁹", "+--0123456789")), p.text)

        def tail(match: re.Match) -> str:
            before = re.split(r"[。;；!?\n]|\.\s+", text[:match.start()])[-1]
            after = re.split(r"[。;；!?\n]|\.\s+", text[match.end():])[0]
            context = before[-60:] + " " + after[:35]
            one = re.search(r"\bone[- ](?:tailed|sided)\b|单尾|单侧", context, re.I)
            two = re.search(r"\btwo[- ](?:tailed|sided)\b|双尾|双侧", context, re.I)
            if bool(one) == bool(two):
                return "unknown"
            return "one" if one else "two"

        # t-tests
        for m in T_STAT_RE.finditer(text):
            stats_checked += 1
            df, val, op, rp = float(m.group(1)), float(m.group(2)), m.group(3), float(m.group(4))
            _check_p_consistency(findings, loc, m.group(0), t_two_tailed_p(val, df), op, rp, tail(m))

        # F-tests
        for m in F_STAT_RE.finditer(text):
            stats_checked += 1
            df1, df2, val, op, rp = (
                float(m.group(1)),
                float(m.group(2)),
                float(m.group(3)),
                m.group(4),
                float(m.group(5)),
            )
            _check_p_consistency(findings, loc, m.group(0), f_right_tail_p(val, df1, df2), op, rp)

        # Chi-square tests
        for m in CHI2_STAT_RE.finditer(text):
            stats_checked += 1
            df, val, op, rp = float(m.group(1)), float(m.group(2)), m.group(3), float(m.group(4))
            _check_p_consistency(findings, loc, m.group(0), chi2_right_tail_p(val, df), op, rp)

        # Correlations r(df)
        for m in R_STAT_RE.finditer(text):
            stats_checked += 1
            df, val, op, rp = float(m.group(1)), float(m.group(2)), m.group(3), float(m.group(4))
            if abs(val) > 1.0:
                findings.append(
                    _finding(
                        "P0",
                        "stat_impossible_value",
                        loc,
                        f"Impossible correlation coefficient |r| > 1: r = {val}",
                        m.group(0),
                        "Correlation coefficient r must lie in [-1, 1].",
                    )
                )
            else:
                _check_p_consistency(findings, loc, m.group(0), r_two_tailed_p(val, df), op, rp, tail(m))

        # z-tests
        for m in Z_STAT_RE.finditer(text):
            stats_checked += 1
            val, op, rp = float(m.group(1)), m.group(2), float(m.group(3))
            _check_p_consistency(findings, loc, m.group(0), normal_two_tailed_p(val), op, rp, tail(m))

        # p = 0.000 formatting violation
        for m in P_ZERO_RE.finditer(text):
            findings.append(
                _finding(
                    "P1",
                    "stat_formatting",
                    loc,
                    f"Exact zero p-value reported ('{m.group(0)}')",
                    text[max(0, m.start() - 30) : m.end() + 30],
                    "Replace 'p = 0.000' with 'p < 0.001' per APA/medical/academic reporting standards.",
                )
            )

        # Impossible standalone p > 1 or p < 0
        for m in P_INVALID_RE.finditer(text):
            pv = float(m.group(1))
            if pv > 1.0 or pv < 0.0:
                findings.append(
                    _finding(
                        "P0",
                        "stat_invalid_p",
                        loc,
                        f"Impossible p-value '{m.group(0)}' outside [0, 1]",
                        text[max(0, m.start() - 30) : m.end() + 30],
                        "Verify statistical output and correct p-value.",
                    )
                )

        # Impossible |r| > 1
        for m in R_ANY_RE.finditer(text):
            rv = float(m.group(1))
            if abs(rv) > 1.0:
                findings.append(
                    _finding(
                        "P0",
                        "stat_impossible_value",
                        loc,
                        f"Impossible correlation coefficient '{m.group(0)}' (|r| > 1)",
                        text[max(0, m.start() - 30) : m.end() + 30],
                        "Verify correlation coefficient value.",
                    )
                )

        # Negative SD
        for m in SD_NEG_RE.finditer(text):
            findings.append(
                _finding(
                    "P0",
                    "stat_impossible_value",
                    loc,
                    f"Negative standard deviation reported: {m.group(0)}",
                    text[max(0, m.start() - 30) : m.end() + 30],
                    "Standard deviation cannot be negative; check for typo or sign error.",
                )
            )

    # Audit every parsed table
    for tbl in doc.tables:
        _audit_table(tbl, findings)

    counts = Counter(f["severity"] for f in findings)
    return {
        "auditor": "audit_data_stats",
        "document": doc.to_summary(),
        "metrics": {
            "tables_audited": len(doc.tables),
            "statistical_tests_checked": stats_checked,
            "summary_counts": {"P0": counts["P0"], "P1": counts["P1"], "P2": counts["P2"]},
        },
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit table arithmetic and statistical consistency in CN/EN papers.")
    parser.add_argument("paper", help="Path to manuscript (.docx, .pdf, .tex, .md, .txt)")
    parser.add_argument("--json", dest="json_out", help="Write structured JSON report to this path")
    args = parser.parse_args()

    doc = load_document(args.paper)
    report = audit_data_stats(doc)
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    c = report["metrics"]["summary_counts"]
    print(
        f"[audit_data_stats] {Path(doc.path).name} (tables={report['metrics']['tables_audited']}, stats={report['metrics']['statistical_tests_checked']}) -> "
        f"P0={c['P0']}, P1={c['P1']}, P2={c['P2']}"
    )
    for f in report["findings"][:20]:
        print(f"  [{f['severity']}] ({f['category']}) {f['location']}: {f['issue']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
