"""Offline Word review and Office template regression tests with real OOXML fixtures."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

from docx import Document
from docx.oxml import OxmlElement
from docx.shared import Pt, RGBColor
from pptx import Presentation
from pptx.util import Inches, Pt as SlidePt

ROOT = Path(__file__).resolve().parents[2]
WORD = ROOT / "resources/skills/docx/scripts"
PPTX = ROOT / "resources/skills/pptx/scripts"
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
C = "http://schemas.openxmlformats.org/package/2006/content-types"
R = "http://schemas.openxmlformats.org/package/2006/relationships"


def read_xml(archive, part):
    return ET.fromstring(archive.read(part))


def text(element, namespace=W, tag="t"):
    return "".join(node.text or "" for node in element.iter(f"{{{namespace}}}{tag}"))


class OfficeDeepLoopTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)

    def data(self, value):
        path = self.root / "input.json"
        path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        return path

    def invoke(self, script, *args, success=True):
        result = subprocess.run(
            [sys.executable, "-B", "-E", "-s", "-X", "utf8", str(script), *map(str, args)],
            capture_output=True, encoding="utf-8", timeout=15,
            env={**os.environ, "PYTHONUTF8": "1"}
        )
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def test_native_revisions_and_comments_preserve_styles_and_existing_comment_identity(self):
        source = self.root / "source.docx"
        output = self.root / "review.docx"
        document = Document()
        paragraph = document.add_paragraph("Start ")
        first = paragraph.add_run("old ")
        first.bold = True
        first.font.size = Pt(18)
        second = paragraph.add_run("text")
        second.italic = True
        paragraph.add_run(" end")
        document.add_comment(document.add_paragraph().add_run("Historical note"), "Original comment", "Existing")
        cell = document.add_table(1, 1).cell(0, 0).paragraphs[0]
        cell.add_run("review ")
        cell.add_run("me and remove")
        document.add_paragraph("Stable anchor")
        document.save(source)
        original = source.read_bytes()

        edits = self.data([
            {"op": "replace", "target": "old text", "replacement": "revised"},
            {"op": "comment", "target": "review me", "comment": "Check the evidence"},
            {"op": "replace", "target": " remove", "replacement": ""},
            {"op": "replace", "target": "", "paragraph": 4, "position": "start", "replacement": "Add "},
            {"op": "replace", "target": "missing", "replacement": "extra"}
        ])
        result = self.invoke(WORD / "revise_docx.py", source, output, edits, "--author", "Professor",
                             "--date", "2026-12-14T12:00:00+08:00")
        self.assertEqual(len(result["applied"]), 4)
        self.assertEqual(result["revision_count"], 4)
        self.assertEqual(result["comment_count"], 1)
        self.assertEqual(result["missed"][0]["target"], "missing")
        self.assertIn("not found", result["missed"][0]["reason"])
        self.assertEqual(source.read_bytes(), original)
        with ZipFile(output) as archive:
            main = read_xml(archive, "word/document.xml")
            self.assertEqual(text(main.find(f".//{{{W}}}del"), tag="delText"), "old text")
            first_insert = main.find(f".//{{{W}}}ins")
            self.assertEqual(text(first_insert), "revised")
            self.assertEqual(first_insert.get(f"{{{W}}}author"), "Professor")
            self.assertEqual(first_insert.get(f"{{{W}}}date"), "2026-12-14T04:00:00Z")
            self.assertIsNotNone(first_insert.find(f".//{{{W}}}b"))
            self.assertIsNotNone(main.find(f".//{{{W}}}del//{{{W}}}i"))
            target = main.find(f".//{{{W}}}tc")
            comments = read_xml(archive, "word/comments.xml")
            self.assertEqual([text(node) for node in comments], ["Original comment", "Check the evidence"])
            comment_id = comments[-1].get(f"{{{W}}}id")
            self.assertNotEqual(comments[0].get(f"{{{W}}}id"), comment_id)
            for marker in ("commentRangeStart", "commentRangeEnd", "commentReference"):
                self.assertEqual(target.find(f".//{{{W}}}{marker}").get(f"{{{W}}}id"), comment_id)
            overrides = read_xml(archive, "[Content_Types].xml").findall(f"{{{C}}}Override")
            self.assertEqual(sum(item.get("PartName") == "/word/comments.xml" for item in overrides), 1)
            relations = read_xml(archive, "word/_rels/document.xml.rels").findall(f"{{{R}}}Relationship")
            self.assertEqual(sum(item.get("Type").endswith("/comments") for item in relations), 1)
        self.assertTrue(self.invoke(WORD / "validate_docx.py", output)["pass"])

    def test_registers_first_comment_and_refuses_source_or_existing_output(self):
        source = self.root / "source.docx"
        output = self.root / "review.docx"
        document = Document()
        document.add_paragraph("Visible text")
        document.save(source)
        original = source.read_bytes()
        changes = self.data([{"op": "comment", "target": "Visible", "comment": "First"}])
        self.assertIn("new path", self.invoke(WORD / "revise_docx.py", source, source, changes, success=False)["error"])
        self.invoke(WORD / "revise_docx.py", source, output, changes)
        verified = output.read_bytes()
        self.assertIn("new path", self.invoke(WORD / "revise_docx.py", source, output, changes, success=False)["error"])
        self.assertEqual(output.read_bytes(), verified)
        self.assertEqual(source.read_bytes(), original)
        with ZipFile(output) as archive:
            self.assertIn("word/comments.xml", archive.namelist())
            self.assertTrue(any(item.get("PartName") == "/word/comments.xml"
                                for item in read_xml(archive, "[Content_Types].xml")))
            self.assertTrue(any(item.get("Target") == "comments.xml"
                                for item in read_xml(archive, "word/_rels/document.xml.rels")))
        self.assertTrue(self.invoke(WORD / "validate_docx.py", output)["pass"])

    def test_word_cross_run_header_footer_and_styled_detail_rows(self):
        template = self.root / "template.docx"
        output = self.root / "filled.docx"
        source = Document()
        paragraph = source.add_paragraph()
        run = paragraph.add_run("Project {{pro")
        run.bold = True
        run.font.color.rgb = RGBColor(32, 64, 96)
        run.font.size = Pt(18)
        paragraph.add_run("ject}} / {{year}} and {{year}} / {{unfilled}}")
        header = source.sections[0].header.paragraphs[0]
        header.add_run("Header {{pro")
        header.add_run("ject}}")
        footer = source.sections[0].footer.paragraphs[0]
        footer.add_run("Footer {{ye")
        footer.add_run("ar}}")
        table = source.add_table(rows=2, cols=2)
        table.cell(0, 0).text = "Equipment"
        table.cell(0, 1).text = "Amount"
        detail = table.cell(1, 0)
        detail.paragraphs[0].add_run("{{item.na").italic = True
        detail.paragraphs[0].add_run("me}}")
        shade = OxmlElement("w:shd")
        shade.set(f"{{{W}}}fill", "DDEEFF")
        detail._tc.get_or_add_tcPr().append(shade)
        table.cell(1, 1).text = "{{item.amount}}"
        source.save(template)
        original = template.read_bytes()
        result = self.invoke(WORD / "fill_docx_template.py", template, output, self.data({
            "fields": {"project": "Laser & Optics", "year": 2026},
            "tables": [{"header": ["Equipment", "Amount"],
                        "rows": [{"name": "Lens", "amount": 20}, {"name": "Mirror", "amount": 30}]}]
        }))
        self.assertEqual(result["replaced_count"], 9)
        self.assertEqual(result["table_rows_added"], 2)
        self.assertEqual(result["unfilled_placeholders"], ["{{unfilled}}"])
        self.assertEqual(template.read_bytes(), original)
        with ZipFile(output) as archive:
            document = read_xml(archive, "word/document.xml")
            self.assertEqual(text(document.find(f".//{{{W}}}p")), "Project Laser & Optics / 2026 and 2026 / {{unfilled}}")
            run = document.find(f".//{{{W}}}r")
            self.assertEqual(run.find(f".//{{{W}}}color").get(f"{{{W}}}val"), "204060")
            self.assertEqual(run.find(f".//{{{W}}}sz").get(f"{{{W}}}val"), "36")
            self.assertEqual(text(read_xml(archive, "word/header1.xml")), "Header Laser & Optics")
            self.assertEqual(text(read_xml(archive, "word/footer1.xml")), "Footer 2026")
            rows = document.findall(f".//{{{W}}}tr")
            self.assertEqual([text(row) for row in rows], ["EquipmentAmount", "Lens20", "Mirror30"])
            for row in rows[1:]:
                self.assertEqual(row.find(f".//{{{W}}}shd").get(f"{{{W}}}fill"), "DDEEFF")
                self.assertIsNotNone(row.find(f".//{{{W}}}i"))
        self.assertTrue(self.invoke(WORD / "validate_docx.py", output)["pass"])

    def test_pptx_fills_text_boxes_and_tables_and_keeps_package_parts_byte_identical(self):
        template = self.root / "master-template.pptx"
        output = self.root / "unit-deck.pptx"
        source = Presentation()
        slide = source.slides.add_slide(source.slide_layouts[6])
        box = slide.shapes.add_textbox(Inches(1), Inches(1), Inches(7), Inches(2))
        paragraph = box.text_frame.paragraphs[0]
        first = paragraph.add_run()
        first.text = "FY {{mon"
        first.font.bold = True
        first.font.size = SlidePt(23)
        paragraph.add_run().text = "th}} and {{month}} {{pending}}"
        cell = slide.shapes.add_table(1, 1, Inches(1), Inches(4), Inches(7), Inches(1)).table.cell(0, 0)
        line = cell.text_frame.paragraphs[0]
        line.add_run().text = "{{am"
        line.add_run().text = "ount}}"
        source.save(template)
        original = template.read_bytes()
        data = self.data({"month": "December", "amount": 234})
        result = self.invoke(PPTX / "prepare_deck_template.py", template, "--data", data, "--out", output)
        self.assertEqual(result["replaced_count"], 3)
        self.assertEqual(result["unfilled_placeholders"], ["{{pending}}"])
        self.assertEqual(template.read_bytes(), original)
        self.assertIn("new path", self.invoke(
            PPTX / "prepare_deck_template.py", template, "--data", data, "--out", template, success=False
        )["error"])
        with ZipFile(template) as before, ZipFile(output) as after:
            self.assertEqual(before.namelist(), after.namelist())
            for part in before.namelist():
                if part != "ppt/slides/slide1.xml":
                    self.assertEqual(before.read(part), after.read(part), part)
            slide_xml = read_xml(after, "ppt/slides/slide1.xml")
            self.assertIn("FY December and December {{pending}}", text(slide_xml, namespace=A))
            prop = slide_xml.find(f".//{{{A}}}rPr")
            self.assertEqual(prop.get("sz"), "2300")
            self.assertEqual(prop.get("b"), "1")
            self.assertEqual(text(slide_xml.find(f".//{{{A}}}tc"), namespace=A), "234")
        self.assertTrue(self.invoke(PPTX / "validate_pptx.py", output)["pass"])


if __name__ == "__main__":
    unittest.main()
