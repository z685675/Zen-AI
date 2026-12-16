#!/usr/bin/env python3
"""End-to-end offline tests for thesis-paper-audit (CN .docx, EN .docx, .tex+.bib, batch similarity)."""

from __future__ import annotations

import math
import sys
import tempfile
import unittest
from unittest.mock import patch
import time
import zipfile
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parents[2] / "resources" / "curated-skills" / "thesis-paper-audit" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

from _doc_loader import load_document  # noqa: E402
from audit_citations import audit_citations  # noqa: E402
from audit_data_stats import (  # noqa: E402
    audit_data_stats,
    chi2_right_tail_p,
    f_right_tail_p,
    normal_two_tailed_p,
    r_two_tailed_p,
    t_two_tailed_p,
)
from audit_format import DEFAULT_RULES, audit_format  # noqa: E402
from audit_similarity import SCOPE_DISCLAIMER, run_similarity_audit  # noqa: E402


def _xml_escape(s: str) -> str:
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _build_minimal_docx(path: Path, body_xml: str) -> None:
    content_types = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>"""
    rels = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""
    styles = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="Heading 2"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="Heading 3"/></w:style>
</w:styles>"""
    document = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>{body_xml}</w:body>
</w:document>"""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types)
        zf.writestr("_rels/.rels", rels)
        zf.writestr("word/styles.xml", styles)
        zf.writestr("word/document.xml", document)


def _p(text: str, style: str = "", font: str = "宋体", size_pt: float = 12.0) -> str:
    ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ""
    sz = int(size_pt * 2)
    rpr = f'<w:rPr><w:rFonts w:eastAsia="{font}" w:ascii="Times New Roman"/><w:sz w:val="{sz}"/></w:rPr>'
    return f"<w:p>{ppr}<w:r>{rpr}<w:t>{_xml_escape(text)}</w:t></w:r></w:p>"


def _tbl(rows: list[list[str]], with_vertical_borders: bool = False) -> str:
    v_val = "single" if with_vertical_borders else "none"
    ih_val = "single" if with_vertical_borders else "none"
    tbl_pr = f"""<w:tblPr><w:tblBorders>
      <w:top w:val="single" w:sz="12"/>
      <w:bottom w:val="single" w:sz="12"/>
      <w:left w:val="{v_val}" w:sz="4"/>
      <w:right w:val="{v_val}" w:sz="4"/>
      <w:insideV w:val="{v_val}" w:sz="4"/>
      <w:insideH w:val="{ih_val}" w:sz="4"/>
    </w:tblBorders></w:tblPr>"""
    trs = []
    for row in rows:
        tcs = "".join(f"<w:tc><w:p><w:r><w:t>{_xml_escape(c)}</w:t></w:r></w:p></w:tc>" for c in row)
        trs.append(f"<w:tr>{tcs}</w:tr>")
    return f"<w:tbl>{tbl_pr}{''.join(trs)}</w:tbl>"


class TestThesisPaperAudit(unittest.TestCase):
    def test_similarity_top30_memory(self):
        import tracemalloc
        from _doc_loader import LoadedDocument, ParagraphInfo
        from audit_similarity import _self_matches
        txt = ("这是中英混合重复段落用于测试查重算法内存占用以及排序稳定性 alpha beta gamma delta " * 4)[:161]
        doc = LoadedDocument("example.txt", "txt", "zh", [ParagraphInfo(i, txt) for i in range(320)])
        tracemalloc.start()
        try:
            matches, hits = _self_matches(doc, 0.55)
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        print(f"320 paragraphs, {len(txt)} chars each, hits={hits}, peak_bytes={peak}")
        self.assertEqual(hits, 51040)
        self.assertEqual([(m["paragraph_a"], m["paragraph_b"]) for m in matches],
                         [(0, j) for j in range(1, 31)])
        self.assertTrue(all(m["similarity"] == 1 and m["excerpt_a"] == txt[:140] for m in matches))
        self.assertLess(peak, 8 * 1024 * 1024)

    def test_table_subtotals_and_merges(self):
        from _doc_loader import TableInfo, W_NS, _extract_docx_table
        from audit_data_stats import _audit_table
        import xml.etree.ElementTree as ET
        rows = [["组", "数量"], ["a", "1"], ["b", "2"], ["A组小计", "3"], ["c", "4"],
                ["d", "5"], ["小计", "9"], ["合计", "12"], ["e", "4"], ["f", "1"],
                ["Subtotal", "5"], ["合计", "5"], ["总计", "17"]]
        findings = []
        _audit_table(TableInfo(1, rows), findings)
        self.assertFalse(any(f["severity"] == "P0" for f in findings))
        rows[6][1] = "90"
        _audit_table(TableInfo(1, rows), findings)
        self.assertEqual(sum(f["category"] == "table_arithmetic" for f in findings), 1)

        def cell(text, prop=""):
            return f"<w:tc><w:tcPr>{prop}</w:tcPr><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:tc>"

        def row(*cells):
            return "<w:tr>" + "".join(cells) + "</w:tr>"

        source = (f'<w:tbl xmlns:w="{W_NS}">' + row(cell("类别"), cell("编号"), cell("数量"))
                  + row(cell("A", '<w:vMerge w:val="restart"/>'), cell("1"), cell("30"))
                  + row(cell("", "<w:vMerge/>"), cell("2"), cell("40"))
                  + row(cell("合计", '<w:gridSpan w:val="2"/>'), cell("70")) + "</w:tbl>")
        tbl = _extract_docx_table(ET.fromstring(source), 1)
        self.assertEqual(tbl.rows[-1], ["合计", "", "70"])
        self.assertFalse(tbl.uncertain_grid)
        findings = []
        _audit_table(tbl, findings)
        self.assertFalse(any(f["severity"] == "P0" for f in findings))
        tbl.rows[-1][-1] = "71"
        _audit_table(tbl, findings)
        self.assertTrue(any(f["category"] == "table_arithmetic" for f in findings))
        findings = []
        _audit_table(_extract_docx_table(ET.fromstring(source.replace('val="2"', 'val="99999999"')), 1), findings)
        self.assertEqual([f["severity"] for f in findings], ["P2"])

    def test_bilingual_reference_headings(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "paper.docx"
            for heading in ("参考文献 References", "参考文献 / References", "参考文献（References）",
                            "6 参考文献 References", "第六章 参考文献", "References", "6. References"):
                with self.subTest(heading=heading):
                    _build_minimal_docx(path, _p("Test [1] and [2].") + _p(heading, "Heading1") +
                                        _p("[1] Chen A. Sample Study [J]. Demo Journal, 2024."))
                    doc = load_document(str(path))
                    self.assertEqual(doc.paragraphs[1].heading_level, 1)
                    report = audit_citations(doc)
                    self.assertEqual(report["metrics"]["references_parsed"], 1)
                    missing = [f["location"] for f in report["findings"] if f["category"] == "missing_reference"]
                    self.assertEqual(missing, ["[2]"])

    def test_missing_bibliography_has_no_cascade(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "paper.docx"
            for heading in ("", "参考文献 References"):
                _build_minimal_docx(path, _p(r"参考文献示例 [1] [2] (Smith, 2020) \cite{key}") + _p(heading, "Heading1"))
                for style in ("gb7714", "ieee", "latex", "apa"):
                    report = audit_citations(load_document(str(path)), style=style)
                    self.assertEqual(report["metrics"]["references_parsed"], 0)
                    self.assertEqual([f["category"] for f in report["findings"]], ["references_missing"])

    def test_tail_exponent_and_chinese_boundaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "stats.txt"
            for statement in ("one-tailed z = 1.75, p = .0401", "单尾z = 1.75, p = .0401",
                              "z = 4.42, p = 1e-5", "z = 3.68, p = 2.3×10⁻⁴"):
                path.write_text(statement, encoding="utf8")
                result = audit_data_stats(load_document(str(path)))
                self.assertEqual(result["metrics"]["statistical_tests_checked"], 1)
                self.assertEqual(result["findings"], [], statement)
            path.write_text("检验结果t(20) = 3.2, p = .6", encoding="utf8")
            self.assertEqual(audit_data_stats(load_document(str(path)))["findings"][0]["severity"], "P0")
            path.write_text("z = 1.75, p = .0401", encoding="utf8")
            self.assertEqual(audit_data_stats(load_document(str(path)))["findings"][0]["severity"], "P2")

    def test_docx_budgets_and_scope(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "merged.docx"
            _build_minimal_docx(path, _p("Hello") + '<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>')
            warnings = str(load_document(str(path)).to_summary()["warnings"])
            for token in ("Merged", "headers", "footers", "comments"):
                self.assertIn(token, warnings)
            for key in ("MAX_XML_PART", "MAX_XML_TOTAL"):
                with patch("_doc_loader." + key, 20), self.assertRaises(ValueError):
                    load_document(str(path))

    def test_online_verification_is_bounded_and_doi_first(self):
        from audit_citations import RefEntry
        from _doc_loader import LoadedDocument
        doc = LoadedDocument("local", "txt", "en")
        for n in (-1, 0, 101):
            with self.assertRaises(ValueError):
                audit_citations(doc, verify_online=True, max_online=n)
        refs = [RefEntry(1, "one", title="Example public title"), RefEntry(2, "two", doi="10.1234/demo")]
        with patch("audit_citations._parse_reference_paragraphs", return_value=refs), \
                patch("audit_citations._fetch_json", return_value=None) as fetch:
            result = audit_citations(doc, verify_online=True, max_online=1)
            self.assertEqual(result["online_metadata_scope"], ["Crossref: DOI"])
            self.assertIn("crossref", fetch.call_args.args[0])
            fetch.side_effect = lambda *_: time.sleep(0.1)
            self.assertTrue(audit_citations(doc, verify_online=True, online_budget=0.01)["online_budget_expired"])

    def test_similarity_limits(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("a.txt", "b.txt"):
                (Path(tmp) / name).write_text("First paragraph.\n\nSecond paragraph.", encoding="utf8")
            for key in ("MAX_DOCUMENTS", "MAX_PARAGRAPHS", "MAX_CHARACTERS", "MAX_PARAGRAPH_PAIRS"):
                with patch("audit_similarity." + key, 1), self.assertRaises(ValueError, msg=key):
                    run_similarity_audit(tmp)

    def test_pure_python_stat_distributions_accuracy(self) -> None:
        # Reference values verified against standard statistical tables / SciPy
        self.assertAlmostEqual(normal_two_tailed_p(1.96), 0.0499958, places=5)
        self.assertAlmostEqual(t_two_tailed_p(2.0484, 28), 0.05000, places=4)
        self.assertAlmostEqual(t_two_tailed_p(1.42, 28), 0.16665, places=4)
        self.assertAlmostEqual(f_right_tail_p(0.85, 2, 45), 0.43415, places=4)
        self.assertAlmostEqual(chi2_right_tail_p(3.8415, 1), 0.05000, places=4)
        self.assertAlmostEqual(r_two_tailed_p(0.42, 48), 0.00239, places=4)

    def test_chinese_thesis_docx_catches_all_planted_defects(self) -> None:
        repeated_para = (
            "本研究基于多源遥感影像与地面观测数据，构建了融合时空注意力机制的区域碳汇估算模型，"
            "并在华东三个典型流域进行了长达十年的独立交叉验证，结果显示该方法显著降低了季节性偏差。"
        )
        body = "".join(
            [
                _p("摘 要", style="Heading1"),
                _p(
                    "本文针对区域生态碳汇精确估算难题，提出了一种融合多尺度特征的深度学习预测框架。"
                    "实验在三个典型流域开展了为期十年的长序列验证，结果表明该模型在均方根误差和决定系数上均明显优于传统回归基线，为双碳目标下的生态监测提供了可靠工具。"
                ),
                _p("关键词：碳汇估算；深度学习；遥感监测；时空注意力"),
                _p("1 引言", style="Heading1"),
                _p(repeated_para + "早期研究[1]与近期综述[3]均指出样本异质性是核心瓶颈，后续实验[2,4]进一步验证了这一点。"),
                _p("1.1 研究背景", style="Heading2"),
                _p("此处存在中英文标点混用,且留有待补充占位符。详情见表 1 和表 2。"),
                _p("1.3 方法对比", style="Heading2"),  # Missing 1.2!
                _p("本段故意使用异常大号字体进行排版检查测试，且长度超过二十五个字符以确保进入正文段落统计。", size_pt=16.0),
                _p("表 1 实验分组样本与占比统计"),
                _tbl(
                    [
                        ["组别", "样本数", "占比(%)"],
                        ["对照组", "40", "40.0"],
                        ["实验组A", "35", "35.25"],
                        ["实验组B", "25", "20.0"],  # Sum=95.25% (wrong!), count sum=100
                        ["合计", "110", "100.0"],  # Reported 110 != 100!
                    ],
                    with_vertical_borders=True,
                ),
                _p("表 3 消融实验结果"),  # Missing 表 2!
                _tbl([["模型", "RMSE"], ["完整模型", "0.12"], ["去注意力", "0.19"]], with_vertical_borders=False),
                _p("2 结果与讨论", style="Heading1"),
                _p(
                    "统计检验显示两组均值差异显著 t(28) = 1.42, p = 0.012，此外另一项检验报告 p = 0.000，"
                    "相关分析给出 r = 1.25，标准差 SD = -2.3。"
                ),
                _p(repeated_para),  # Internal self-duplication!
                _p("参考文献", style="Heading1"),
                _p("[1] 张三, 李四. 区域碳汇遥感反演进展[J]. 生态学报, 2021, 41(2): 100-112."),
                _p("[2] 王五. 时空神经网络在环境监测中的应用. 计算机学报, 2022, 45(3): 50-61."),  # Missing [J]
                _p("[3] Zhao L, Chen M, et al. Deep carbon modeling[J]. Remote Sensing, 2023, 15(1): 12-25."),
                _p("[5] 张三, 李四. 区域碳汇遥感反演进展[J]. 生态学报, 2021, 41(2): 100-112."),  # Duplicate + uncited!
            ]
        )

        with tempfile.TemporaryDirectory() as tmp:
            fp = Path(tmp) / "cn_thesis.docx"
            _build_minimal_docx(fp, body)
            doc = load_document(str(fp))
            self.assertEqual(doc.language, "zh")

            fmt = audit_format(doc, dict(DEFAULT_RULES))
            fmt_cats = {f["category"] for f in fmt["findings"]}
            self.assertIn("section_numbering", fmt_cats)  # missing 1.2
            self.assertIn("caption_numbering", fmt_cats)  # missing Table 2
            self.assertIn("cross_reference", fmt_cats)  # ref to missing Table 2 + uncited Table 3
            self.assertIn("three_line_table", fmt_cats)  # vertical borders on Table 1
            self.assertIn("typography", fmt_cats)  # 16pt outlier
            self.assertIn("placeholder", fmt_cats)  # 待补充
            self.assertIn("punctuation", fmt_cats)  # half-width comma in CN

            cit = audit_citations(doc, style="auto", verify_online=False)
            self.assertEqual(cit["metrics"]["detected_style"], "gb7714")
            cit_cats = {f["category"] for f in cit["findings"]}
            self.assertIn("missing_reference", cit_cats)  # [4] missing
            self.assertIn("uncited_reference", cit_cats)  # [5] uncited
            self.assertIn("citation_order", cit_cats)  # [3] before [2]
            self.assertIn("duplicate_reference", cit_cats)  # [5] dup of [1]
            self.assertIn("gb7714_format", cit_cats)  # [2] missing [J]

            st = audit_data_stats(doc)
            st_cats = {f["category"] for f in st["findings"]}
            self.assertIn("table_arithmetic", st_cats)  # 110 != 100
            self.assertIn("table_percentage_sum", st_cats)  # 95.25% != 100%
            self.assertIn("decimal_consistency", st_cats)  # 1 vs 2 decimals
            self.assertIn("statcheck_decision_error", st_cats)  # t(28)=1.42, p=0.012
            self.assertIn("stat_formatting", st_cats)  # p = 0.000
            self.assertIn("stat_impossible_value", st_cats)  # r=1.25 & SD=-2.3

            sim = run_similarity_audit(str(fp))
            self.assertEqual(sim["scope_disclaimer"], SCOPE_DISCLAIMER)
            self.assertTrue(any(f["category"] == "self_duplication" for f in sim["findings"]))

    def test_english_apa_and_peer_group_similarity(self) -> None:
        copied_en = (
            "Large language models exhibit strong performance on structured scientific extraction benchmarks "
            "when paired with deterministic verification scripts that independently audit numerical claims "
            "and cross-check reference metadata across public scholarly databases."
        )
        body_a = "".join(
            [
                _p("Abstract", style="Heading1"),
                _p(
                    "This study evaluates automated audit pipelines for scientific manuscripts across clinical and "
                    "computational benchmarks. We analyze 120 peer-reviewed manuscripts and demonstrate that "
                    "deterministic verification catches reporting inconsistencies reliably. " * 3
                ),
                _p("Keywords: manuscript audit; reproducibility; statistical consistency; citation verification"),
                _p("1 Introduction", style="Heading1"),
                _p(copied_en + " Prior work (Smith, 2023) established baseline protocols, while (Ghost, 2024) was never listed."),
                _p("2 Results", style="Heading1"),
                _p(
                    "ANOVA showed F(2, 45) = 0.85, p = 0.020 (planted decision error). "
                    "In contrast, chi2(1) = 4.20, p = 0.040 and r(48) = 0.42, p = 0.002 were accurate."
                ),
                _p("References", style="Heading1"),
                _p("Zhang, W. (2022). Automated review systems. Nature Methods, 19(4), 401-410."),
                _p("Smith, J., et al (2023). Reproducible peer review. Science, 380(12), 112-119."),  # out of A-Z + 'et al' missing dot
                _p("Unused, A. (2021). Uncited background monograph. Academic Press."),
            ]
        )
        body_b = "".join(
            [
                _p("Abstract", style="Heading1"),
                _p("Another student submission in the same cohort sharing substantial verbatim text."),
                _p("1 Introduction", style="Heading1"),
                _p(copied_en),
            ]
        )

        with tempfile.TemporaryDirectory() as tmp:
            pa = Path(tmp) / "student_a.docx"
            pb = Path(tmp) / "student_b.docx"
            _build_minimal_docx(pa, body_a)
            _build_minimal_docx(pb, body_b)

            doc_a = load_document(str(pa))
            self.assertEqual(doc_a.language, "en")

            cit = audit_citations(doc_a, style="auto")
            self.assertEqual(cit["metrics"]["detected_style"], "apa")
            cit_cats = {f["category"] for f in cit["findings"]}
            self.assertIn("missing_reference", cit_cats)  # Ghost, 2024
            self.assertIn("uncited_reference", cit_cats)  # Unused, 2021 & Zhang, 2022
            self.assertIn("reference_sorting", cit_cats)  # Zhang before Smith
            self.assertIn("reference_format", cit_cats)  # et al missing period

            st = audit_data_stats(doc_a)
            # Only F(2,45)=0.85, p=0.020 should trigger; chi2 and r are valid -> zero false positives!
            stat_findings = [f for f in st["findings"] if f["category"].startswith("stat")]
            self.assertEqual(len(stat_findings), 1)
            self.assertEqual(stat_findings[0]["severity"], "P0")
            self.assertEqual(stat_findings[0]["category"], "statcheck_decision_error")

            sim = run_similarity_audit(tmp)
            self.assertEqual(sim["metrics"]["pairs_compared"], 1)
            self.assertGreaterEqual(sim["pairwise_comparisons"][0]["overlap_pct_of_b"], 50.0)
            self.assertTrue(any(f["category"] == "peer_group_similarity" for f in sim["findings"]))

    def test_latex_and_bib_audit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tex = Path(tmp) / "paper.tex"
            bib = Path(tmp) / "refs.bib"
            tex.write_text(
                "\\section{Intro}\nTransformers \\cite{vaswani2017,missing2025} changed NLP.\n",
                encoding="utf-8",
            )
            bib.write_text(
                "@inproceedings{vaswani2017,\n  author={Ashish Vaswani},\n  title={Attention Is All You Need},\n  year={2017}\n}\n"
                "@article{unused2020,\n  author={Jane Doe},\n  title={Unused Study},\n  year={2020}\n}\n",
                encoding="utf-8",
            )
            doc = load_document(str(tex))
            cit = audit_citations(doc, bib_path=bib, style="auto")
            self.assertEqual(cit["metrics"]["detected_style"], "latex")
            issues = {(f["category"], f["location"]) for f in cit["findings"]}
            self.assertIn(("missing_reference", "\\cite{missing2025}"), issues)
            self.assertIn(("uncited_reference", "BibTeX @unused2020"), issues)


if __name__ == "__main__":
    unittest.main(verbosity=2)
