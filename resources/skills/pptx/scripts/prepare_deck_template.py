#!/usr/bin/env python3
"""Prepare a built-in deck spec or fill an existing PPTX template copy."""

from __future__ import annotations

import argparse
import json
import re
import shutil
import tempfile
from pathlib import Path
from xml.dom import Node, minidom
from zipfile import ZipFile

from validate_pptx import DRAWING_NS, PRESENTATION_NS, validate_pptx


TEMPLATE_DIR = Path(__file__).resolve().parents[1] / "assets" / "deck-templates"
PLACEHOLDER = re.compile(r"\{\{([\w.-]+)\}\}")


def template_files() -> list[Path]:
    return sorted(TEMPLATE_DIR.glob("*.json"))


def load_template(name: str) -> dict:
    path = TEMPLATE_DIR / (name if name.endswith(".json") else f"{name}.json")
    if not path.exists():
        available = ", ".join(item.stem for item in template_files())
        raise FileNotFoundError(f"template not found: {name}. Available: {available}")
    return json.loads(path.read_text(encoding="utf-8"))


def placeholder_fields(mapping, prefix=""):
    if not isinstance(mapping, dict):
        raise ValueError("Expected a JSON object of placeholder values")
    fields = {}
    for key, value in mapping.items():
        key = prefix + key
        if isinstance(value, dict):
            fields.update(placeholder_fields(value, key + "."))
        else:
            if isinstance(value, list):
                raise ValueError("Placeholder values must be JSON scalars")
            text = value if isinstance(value, str) else ("" if value is None else json.dumps(value, allow_nan=False))
            if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", text):
                raise ValueError("Text contains an invalid XML character")
            fields[key] = text
    return fields


def text_runs(paragraph):
    group = []
    for run in paragraph.childNodes:
        if run.nodeType != Node.ELEMENT_NODE:
            continue
        if run.namespaceURI == DRAWING_NS and run.localName == "r":
            texts = [node for node in run.childNodes if node.namespaceURI == DRAWING_NS and node.localName == "t"]
            if len(texts) == 1:
                node = texts[0]
                text = "".join(child.data for child in node.childNodes
                               if child.nodeType in (Node.TEXT_NODE, Node.CDATA_SECTION_NODE))
                if text:
                    group.append((node, text))
                continue
        if group:
            yield group
            group = []
    if group:
        yield group


def fill_slide(document, fields):
    changed = 0
    unfilled = set()
    for paragraph in document.getElementsByTagNameNS(DRAWING_NS, "p"):
        for group in list(text_runs(paragraph)):
            original = "".join(text for _, text in group)
            pending = {}
            for match in reversed(list(PLACEHOLDER.finditer(original))):
                if match[1] not in fields:
                    unfilled.add(match[0])
                    continue
                offset = 0
                for node, text in group:
                    next_offset = offset + len(text)
                    if offset < match.end() and next_offset > match.start():
                        lo = max(0, match.start() - offset)
                        hi = min(len(text), match.end() - offset)
                        before = pending.get(node, text)
                        insertion = fields[match[1]] if offset <= match.start() else ""
                        pending[node] = before[:lo] + insertion + before[hi:]
                    offset = next_offset
                changed += 1
            for node, text in pending.items():
                while node.firstChild:
                    node.removeChild(node.firstChild)
                node.appendChild(document.createTextNode(text))
                if text != text.strip():
                    node.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve")
    return changed, unfilled


def fill_pptx(template, destination, data):
    template, destination = Path(template), Path(destination)
    if template.resolve() == destination.resolve() or destination.exists() or destination.is_symlink():
        raise ValueError("Output must be a new path distinct from the template")
    if template.suffix.lower() != ".pptx" or destination.suffix.lower() != ".pptx":
        raise ValueError("Template and output must be PPTX files")
    fields = placeholder_fields(data)
    replaced = 0
    unfilled = set()
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".zen-pptx-") as scratch:
        staged = Path(scratch) / "output.pptx"
        with ZipFile(template) as original, ZipFile(staged, "w") as copy:
            entries = original.infolist()
            if (len(entries) > 10000 or len(set(original.namelist())) != len(entries)
                    or sum(entry.file_size for entry in entries) > 512 * 1024 * 1024):
                raise ValueError("PPTX package has duplicate entries or exceeds size limits")
            if any(entry.filename.startswith("_xmlsignatures/") for entry in entries):
                raise ValueError("Editing would invalidate an existing presentation signature")
            for entry in entries:
                content = original.read(entry)
                # Reject DTDs before using parsers, including the validation pass.
                if entry.filename.endswith((".xml", ".rels")) and (
                    len(content) > 64 * 1024 * 1024 or b"<!DOCTYPE" in content.replace(b"\x00", b"").upper()
                ):
                    raise ValueError("Unsupported XML size or DTD")
                if re.fullmatch(r"ppt/slides/slide\d+\.xml", entry.filename):
                    slide = minidom.parseString(content)
                    if slide.documentElement.namespaceURI != PRESENTATION_NS:
                        raise ValueError("Invalid slide namespace")
                    count, missing = fill_slide(slide, fields)
                    if count:
                        content = slide.toxml(encoding="utf-8")
                        replaced += count
                    unfilled.update(missing)
                copy.writestr(entry, content)
        validation = validate_pptx(staged)
        if not validation["pass"]:
            raise ValueError("PPTX validation failed: " + json.dumps(validation, ensure_ascii=False))
        with staged.open("rb") as prepared, destination.open("xb") as final:
            try:
                shutil.copyfileobj(prepared, final)
            except OSError:
                final.close()
                destination.unlink(missing_ok=True)
                raise
    return {"replaced_count": replaced, "unfilled_placeholders": sorted(unfilled), "output_path": str(destination.resolve())}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("template", nargs="?", help="Built-in template name or user .pptx path.")
    parser.add_argument("--title", help="Override the deck title.")
    parser.add_argument("--out", help="Write the deck spec or a new PPTX copy to this path.")
    parser.add_argument("--data", type=Path, help="JSON placeholder values for an existing PPTX.")
    parser.add_argument("--list", action="store_true", help="List available templates.")
    args = parser.parse_args()

    if args.list:
        for path in template_files():
            print(path.stem)
        return 0

    if not args.template:
        parser.error("template is required unless --list is used")

    if args.data or Path(args.template).suffix.lower() == ".pptx":
        if not args.data or not args.out or args.title:
            parser.error("PPTX filling requires --data and --out; use the JSON to set title placeholders")
        try:
            result = fill_pptx(args.template, args.out, json.loads(args.data.read_text(encoding="utf-8-sig")))
            print(json.dumps(result, ensure_ascii=False, indent=2))
        except Exception as error:
            print(json.dumps({"error": str(error)}, ensure_ascii=False))
            return 1
        return 0

    spec = load_template(args.template)
    if args.title:
        spec["title"] = args.title
        if spec.get("slides"):
            spec["slides"][0]["title"] = args.title

    output = json.dumps(spec, ensure_ascii=False, indent=2)
    if args.out:
        Path(args.out).write_text(output, encoding="utf-8")
    print(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
