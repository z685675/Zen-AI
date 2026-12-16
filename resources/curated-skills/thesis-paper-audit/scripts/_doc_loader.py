#!/usr/bin/env python3
"""Unified lightweight document loader for .docx, .pdf, .tex, .md, and .txt manuscripts.

Uses only Python stdlib for .docx (pure OOXML ZIP parsing), .tex, .md, and .txt,
with optional PyMuPDF (fitz) or pypdf for .pdf files.
"""

from __future__ import annotations

import os
import re
import zipfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
W = f"{{{W_NS}}}"

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
LATIN_WORD_RE = re.compile(r"[A-Za-z]+(?:[-'][A-Za-z]+)*")


@dataclass
class ParagraphInfo:
    index: int  # 1-based paragraph index
    text: str
    style: str = ""
    heading_level: Optional[int] = None
    fonts: list[str] = field(default_factory=list)
    font_sizes_pt: list[float] = field(default_factory=list)
    line_spacing: Optional[float] = None
    line_rule: str = ""
    has_superscript_digits: bool = False
    section_hint: str = "body"


@dataclass
class TableBordersInfo:
    has_vertical_borders: bool = False
    has_inside_horizontal_borders: bool = False
    has_top_border: bool = False
    has_bottom_border: bool = False
    explicit_border_checked: bool = False


@dataclass
class TableInfo:
    index: int  # 1-based table index
    rows: list[list[str]]
    caption_above: str = ""
    caption_below: str = ""
    borders: TableBordersInfo = field(default_factory=TableBordersInfo)
    uncertain_grid: bool = False


@dataclass
class LoadedDocument:
    path: str
    format: str  # docx | pdf | tex | md | txt
    language: str  # zh | en | bilingual
    paragraphs: list[ParagraphInfo] = field(default_factory=list)
    tables: list[TableInfo] = field(default_factory=list)
    full_text: str = ""
    cjk_chars: int = 0
    en_words: int = 0
    warnings: list[str] = field(default_factory=list)

    def to_summary(self) -> dict[str, Any]:
        return {
            "path": self.path,
            "format": self.format,
            "language": self.language,
            "paragraph_count": len(self.paragraphs),
            "table_count": len(self.tables),
            "cjk_chars": self.cjk_chars,
            "en_words": self.en_words,
            "warnings": self.warnings,
        }


def detect_language(text: str) -> tuple[str, int, int]:
    cjk = len(CJK_RE.findall(text))
    en = len(LATIN_WORD_RE.findall(text))
    if cjk >= 80 and en >= 120:
        ratio = cjk / max(1, cjk + en * 2)
        if 0.2 <= ratio <= 0.8:
            return "bilingual", cjk, en
    if cjk >= en:
        return "zh", cjk, en
    return "en", cjk, en


def _parse_heading_level(style: str, text: str) -> Optional[int]:
    s = (style or "").strip().lower()
    m = re.match(r"^(?:heading|标题|toc)\s*([1-6])$", s)
    if m and not s.startswith("toc"):
        return int(m.group(1))
    m2 = re.match(r"^heading([1-6])$", s)
    if m2:
        return int(m2.group(1))
    # Heuristic for Chinese chapter/section titles if style wasn't set
    stripped = text.strip()
    if len(stripped) <= 60:
        if re.match(r"^第[一二三四五六七八九十百0-9]+章\s*\S+", stripped):
            return 1
        if re.match(r"^\d+\.\d+\.\d+\s+\S+", stripped):
            return 3
        if re.match(r"^\d+\.\d+\s+\S+", stripped):
            return 2
    return None


def _border_is_visible(el: Optional[ET.Element]) -> bool:
    if el is None:
        return False
    val = (el.attrib.get(f"{W}val") or "").strip().lower()
    if val in ("", "none", "nil"):
        return False
    sz = el.attrib.get(f"{W}sz")
    if sz is not None:
        try:
            if int(sz) <= 0:
                return False
        except ValueError:
            pass
    return True


def _extract_docx_paragraph(p_el: ET.Element, idx: int, style_map: dict[str, str]) -> ParagraphInfo:
    ppr = p_el.find(f"{W}pPr")
    style_id = ""
    style_name = ""
    line_spacing = None
    line_rule = ""

    if ppr is not None:
        pstyle = ppr.find(f"{W}pStyle")
        if pstyle is not None:
            style_id = pstyle.attrib.get(f"{W}val", "")
            style_name = style_map.get(style_id, style_id)
        spacing = ppr.find(f"{W}spacing")
        if spacing is not None:
            raw_line = spacing.attrib.get(f"{W}line")
            line_rule = spacing.attrib.get(f"{W}lineRule", "")
            if raw_line:
                try:
                    val = float(raw_line)
                    if line_rule in ("", "auto"):
                        line_spacing = round(val / 240.0, 2)
                    else:
                        line_spacing = round(val / 20.0, 1)  # points
                except ValueError:
                    pass

    parts: list[str] = []
    fonts: list[str] = []
    sizes: list[float] = []
    has_sup_digits = False

    for r in p_el.findall(f".//{W}r"):
        r_text_parts = []
        for child in r:
            if child.tag == f"{W}t" and child.text:
                r_text_parts.append(child.text)
            elif child.tag == f"{W}tab":
                r_text_parts.append("\t")
            elif child.tag == f"{W}br":
                r_text_parts.append("\n")
        r_text = "".join(r_text_parts)
        if not r_text:
            continue
        parts.append(r_text)

        rpr = r.find(f"{W}rPr")
        if rpr is not None:
            rfonts = rpr.find(f"{W}rFonts")
            if rfonts is not None:
                for attr in ("eastAsia", "ascii", "hAnsi"):
                    fv = rfonts.attrib.get(f"{W}{attr}")
                    if fv and fv not in fonts:
                        fonts.append(fv)
            sz = rpr.find(f"{W}sz")
            if sz is not None:
                raw_sz = sz.attrib.get(f"{W}val")
                if raw_sz:
                    try:
                        pt = round(float(raw_sz) / 2.0, 1)
                        if pt not in sizes:
                            sizes.append(pt)
                    except ValueError:
                        pass
            va = rpr.find(f"{W}vertAlign")
            if va is not None and va.attrib.get(f"{W}val") == "superscript":
                if re.search(r"[\[\]0-9,\-–]", r_text):
                    has_sup_digits = True

    text = "".join(parts).strip()
    level = _parse_heading_level(style_name or style_id, text)
    return ParagraphInfo(
        index=idx,
        text=text,
        style=style_name or style_id,
        heading_level=level,
        fonts=fonts,
        font_sizes_pt=sizes,
        line_spacing=line_spacing,
        line_rule=line_rule,
        has_superscript_digits=has_sup_digits,
    )


def _extract_docx_table(tbl_el: ET.Element, idx: int) -> TableInfo:
    rows: list[list[str]] = []
    borders = TableBordersInfo()

    tbl_pr = tbl_el.find(f"{W}tblPr")
    if tbl_pr is not None:
        tbl_borders = tbl_pr.find(f"{W}tblBorders")
        if tbl_borders is not None:
            borders.explicit_border_checked = True
            borders.has_top_border = _border_is_visible(tbl_borders.find(f"{W}top"))
            borders.has_bottom_border = _border_is_visible(tbl_borders.find(f"{W}bottom"))
            borders.has_inside_horizontal_borders = _border_is_visible(tbl_borders.find(f"{W}insideH"))
            if (
                _border_is_visible(tbl_borders.find(f"{W}left"))
                or _border_is_visible(tbl_borders.find(f"{W}right"))
                or _border_is_visible(tbl_borders.find(f"{W}insideV"))
            ):
                borders.has_vertical_borders = True

    uncertain = False
    active_merges: dict[int, int] = {}
    width = len(tbl_el.findall(f"{W}tblGrid/{W}gridCol"))
    tr_list = tbl_el.findall(f"{W}tr")
    for r_idx, tr in enumerate(tr_list):
        row_cells: list[str] = []
        next_merges: dict[int, int] = {}
        if tr.find(f"{W}trPr/{W}gridBefore") is not None or tr.find(f"{W}trPr/{W}gridAfter") is not None:
            uncertain = True
        for tc in tr.findall(f"{W}tc"):
            tc_pr = tc.find(f"{W}tcPr")
            if tc_pr is not None:
                tc_borders = tc_pr.find(f"{W}tcBorders")
                if tc_borders is not None:
                    borders.explicit_border_checked = True
                    if _border_is_visible(tc_borders.find(f"{W}left")) or _border_is_visible(
                        tc_borders.find(f"{W}right")
                    ):
                        borders.has_vertical_borders = True
                    if r_idx == 0 and _border_is_visible(tc_borders.find(f"{W}top")):
                        borders.has_top_border = True
                    if r_idx == len(tr_list) - 1 and _border_is_visible(tc_borders.find(f"{W}bottom")):
                        borders.has_bottom_border = True
                    if 0 < r_idx < len(tr_list) - 1 and _border_is_visible(tc_borders.find(f"{W}bottom")):
                        borders.has_inside_horizontal_borders = True

            cell_texts = []
            for p in tc.findall(f"{W}p"):
                t = "".join(node.text or "" for node in p.findall(f".//{W}t")).strip()
                if t:
                    cell_texts.append(t)
            text = " ".join(cell_texts).strip()
            span_el = tc.find(f"{W}tcPr/{W}gridSpan")
            span = 1
            if span_el is not None:
                raw = span_el.get(f"{W}val", "")
                # Bound expansion even for an invalid or enormous gridSpan.
                if not re.fullmatch(r"[0-9]{1,3}", raw) or not 1 <= int(raw) <= 256:
                    uncertain = True
                else:
                    span = int(raw)
            column = len(row_cells)
            if column + span > 256 or tc.find(f"{W}tcPr/{W}hMerge") is not None:
                uncertain = True
                span = 1
            merge = tc.find(f"{W}tcPr/{W}vMerge")
            if merge is not None:
                state = merge.get(f"{W}val", "continue")
                if state == "continue":
                    if active_merges.get(column) != span or text:
                        uncertain = True
                    text = ""  # keep the column without counting its value twice
                elif state != "restart":
                    uncertain = True
                next_merges[column] = span
            if span > 1 and column > 0 and re.search(r"\d", text):
                uncertain = True
            row_cells.append(text)
            row_cells.extend([""] * (span - 1))
        active_merges = next_merges
        if not width:
            width = len(row_cells)
        if len(row_cells) != width:
            uncertain = True
        if any(c for c in row_cells):
            rows.append(row_cells)

    return TableInfo(index=idx, rows=rows, borders=borders, uncertain_grid=uncertain)


MAX_XML_PART = 16 * 1024 * 1024
MAX_XML_TOTAL = 48 * 1024 * 1024


def _load_docx(file_path: Path) -> LoadedDocument:
    paragraphs: list[ParagraphInfo] = []
    tables: list[TableInfo] = []
    warnings: list[str] = []

    with zipfile.ZipFile(file_path, "r") as zf:
        xml_parts = [part for part in zf.infolist() if part.filename.lower().endswith((".xml", ".rels"))]
        if any(part.file_size > MAX_XML_PART for part in xml_parts) or sum(
            part.file_size for part in xml_parts
        ) > MAX_XML_TOTAL:
            raise ValueError("DOCX XML exceeds decompression budget")
        if len({part.filename for part in xml_parts}) != len(xml_parts):
            raise ValueError("DOCX has duplicate XML parts")
        warnings.append("Body only: headers, footers and comments are not audited.")
        style_map: dict[str, str] = {}
        if "word/styles.xml" in zf.namelist():
            try:
                styles_root = ET.fromstring(zf.read("word/styles.xml"))
                for st in styles_root.findall(f"{W}style"):
                    sid = st.attrib.get(f"{W}styleId", "")
                    name_el = st.find(f"{W}name")
                    if sid and name_el is not None:
                        style_map[sid] = name_el.attrib.get(f"{W}val", sid)
            except Exception as exc:
                warnings.append(f"Failed to parse styles.xml: {exc}")

        if "word/document.xml" not in zf.namelist():
            raise ValueError("Invalid DOCX: missing word/document.xml")
        doc_root = ET.fromstring(zf.read("word/document.xml"))
        body = doc_root.find(f"{W}body")
        if body is None:
            raise ValueError("Invalid DOCX: missing w:body")

        if any(node.tag in {W + "gridSpan", W + "vMerge", W + "hMerge"} for node in body.iter()):
            warnings.append("Merged cells: table column alignment and totals require manual review.")
        if any(node.tag in {W + "ins", W + "del", W + "moveFrom", W + "moveTo"} for node in body.iter()):
            warnings.append("Tracked changes present: confirm the intended revision view before review.")
        p_idx = 0
        t_idx = 0
        last_nonempty_p = ""
        pending_table: Optional[TableInfo] = None

        for child in body:
            if child.tag == f"{W}p":
                p_idx += 1
                pinfo = _extract_docx_paragraph(child, p_idx, style_map)
                if pinfo.text:
                    paragraphs.append(pinfo)
                    if pending_table is not None:
                        pending_table.caption_below = pinfo.text
                        pending_table = None
                    last_nonempty_p = pinfo.text
            elif child.tag == f"{W}tbl":
                t_idx += 1
                tinfo = _extract_docx_table(child, t_idx)
                tinfo.caption_above = last_nonempty_p
                tables.append(tinfo)
                pending_table = tinfo

    full_text = "\n".join(p.text for p in paragraphs)
    lang, cjk, en = detect_language(full_text)
    doc = LoadedDocument(
        path=str(file_path),
        format="docx",
        language=lang,
        paragraphs=paragraphs,
        tables=tables,
        full_text=full_text,
        cjk_chars=cjk,
        en_words=en,
        warnings=warnings,
    )
    _tag_sections(doc)
    return doc


def _load_pdf(file_path: Path) -> LoadedDocument:
    warnings: list[str] = []
    pages_text: list[str] = []
    try:
        import fitz  # type: ignore

        with fitz.open(str(file_path)) as pdf:
            for page in pdf:
                pages_text.append(page.get_text("text") or "")
    except Exception:
        try:
            from pypdf import PdfReader  # type: ignore

            reader = PdfReader(str(file_path))
            for page in reader.pages:
                pages_text.append(page.extract_text() or "")
        except Exception as exc:
            raise RuntimeError(f"Failed to read PDF via pymupdf/pypdf: {exc}") from exc

    raw = "\n\n".join(pages_text)
    paragraphs: list[ParagraphInfo] = []
    idx = 0
    for block in re.split(r"\n\s*\n+", raw):
        cleaned = re.sub(r"\s+", " ", block).strip()
        if not cleaned:
            continue
        idx += 1
        paragraphs.append(
            ParagraphInfo(index=idx, text=cleaned, heading_level=_parse_heading_level("", cleaned))
        )

    full_text = "\n".join(p.text for p in paragraphs)
    lang, cjk, en = detect_language(full_text)
    warnings.append("PDF mode: Word XML font/border checks are unavailable; structural, citation, stat, and similarity checks remain active.")
    doc = LoadedDocument(
        path=str(file_path),
        format="pdf",
        language=lang,
        paragraphs=paragraphs,
        tables=[],
        full_text=full_text,
        cjk_chars=cjk,
        en_words=en,
        warnings=warnings,
    )
    _tag_sections(doc)
    return doc


def _parse_markdown_tables(lines: list[str]) -> list[TableInfo]:
    tables: list[TableInfo] = []
    i = 0
    t_idx = 0
    while i < len(lines):
        line = lines[i].strip()
        if line.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:\-|]+\|$", lines[i + 1].strip()):
            t_idx += 1
            caption_above = lines[i - 1].strip() if i > 0 else ""
            rows: list[list[str]] = []
            header = [c.strip() for c in line.strip("|").split("|")]
            rows.append(header)
            i += 2
            while i < len(lines) and lines[i].strip().startswith("|"):
                row = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                rows.append(row)
                i += 1
            caption_below = lines[i].strip() if i < len(lines) else ""
            tables.append(TableInfo(index=t_idx, rows=rows, caption_above=caption_above, caption_below=caption_below))
        else:
            i += 1
    return tables


def _load_text_like(file_path: Path, fmt: str) -> LoadedDocument:
    raw = file_path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
    lines = raw.split("\n")
    paragraphs: list[ParagraphInfo] = []
    tables: list[TableInfo] = []

    if fmt == "md":
        tables = _parse_markdown_tables(lines)

    idx = 0
    for block in re.split(r"\n\s*\n+", raw):
        text = block.strip()
        if not text:
            continue
        idx += 1
        level = None
        if fmt == "md":
            hm = re.match(r"^(#{1,6})\s+(.+)$", text.splitlines()[0].strip())
            if hm:
                level = len(hm.group(1))
        elif fmt == "tex":
            first = text.splitlines()[0].strip()
            if re.match(r"^\\chapter\*?\{", first):
                level = 1
            elif re.match(r"^\\section\*?\{", first):
                level = 1
            elif re.match(r"^\\subsection\*?\{", first):
                level = 2
            elif re.match(r"^\\subsubsection\*?\{", first):
                level = 3
        if level is None:
            level = _parse_heading_level("", text.splitlines()[0])
        paragraphs.append(ParagraphInfo(index=idx, text=text, heading_level=level))

    full_text = "\n".join(p.text for p in paragraphs)
    lang, cjk, en = detect_language(full_text)
    doc = LoadedDocument(
        path=str(file_path),
        format=fmt,
        language=lang,
        paragraphs=paragraphs,
        tables=tables,
        full_text=full_text,
        cjk_chars=cjk,
        en_words=en,
    )
    _tag_sections(doc)
    return doc


_REFERENCE_HEADING = re.compile(
    r"(?:第[一二三四五六七八九十百\d]+章\s*|\d+(?:\.\d+)*[.、]?\s*)?"
    r"(?:参考文献(?:\s*(?:[/／]?\s*references|[（(]\s*references\s*[)）]))?"
    r"|references|bibliography|works cited|reference list)[:：]?",
    re.IGNORECASE,
)


def is_reference_heading(text: str) -> bool:
    title = re.sub(r"^[#\s\\*]+", "", text).strip()
    return _REFERENCE_HEADING.fullmatch(title) is not None


def _tag_sections(doc: LoadedDocument) -> None:
    current = "body"
    for p in doc.paragraphs:
        t = re.sub(r"^[#\s\\*]+", "", p.text).strip()
        low = t.lower()
        short = len(t) <= 45
        if short and re.match(r"^(?:摘\s*要|中文摘要)$", t):
            current = "abstract_zh"
            p.section_hint = current
            continue
        if short and re.match(r"^(?:abstract|english abstract)$", low):
            current = "abstract_en"
            p.section_hint = current
            continue
        if is_reference_heading(t):
            current = "references"
            p.section_hint = current
            continue
        if short and re.match(r"^(?:致\s*谢|acknowledg(?:e)?ments?|appendix|附\s*录)", low):
            current = "backmatter"
            p.section_hint = current
            continue
        if current in ("abstract_zh", "abstract_en") and p.heading_level == 1:
            current = "body"
        p.section_hint = current


def load_document(path_str: str) -> LoadedDocument:
    p = Path(path_str)
    if not p.exists() or not p.is_file():
        raise FileNotFoundError(f"Document not found: {path_str}")
    ext = p.suffix.lower()
    if ext == ".docx":
        return _load_docx(p)
    if ext == ".pdf":
        return _load_pdf(p)
    if ext == ".tex":
        return _load_text_like(p, "tex")
    if ext in (".md", ".markdown"):
        return _load_text_like(p, "md")
    if ext in (".txt", ".rst"):
        return _load_text_like(p, "txt")
    raise ValueError(f"Unsupported document extension '{ext}'. Supported: .docx, .pdf, .tex, .md, .txt")


def iter_supported_documents(target: str, limit: int = 50) -> list[Path]:
    p = Path(target)
    exts = {".docx", ".pdf", ".tex", ".md", ".txt"}
    if p.is_file():
        return [p]
    if p.is_dir():
        out = []
        for root, _, files in os.walk(p):
            for fn in sorted(files):
                if fn.startswith("~$") or fn.startswith("."):
                    continue
                fp = Path(root) / fn
                if fp.suffix.lower() in exts:
                    if len(out) >= limit:
                        raise ValueError("Too many documents")
                    out.append(fp)
        return sorted(out)
    raise FileNotFoundError(f"Path not found: {target}")
