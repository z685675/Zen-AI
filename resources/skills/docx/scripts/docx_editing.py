"""Package and paragraph helpers for the bundled, standard-library Word editors."""
from __future__ import annotations

import json
import re
import shutil
import tempfile
from pathlib import Path
from xml.dom import Node, minidom
from zipfile import ZIP_DEFLATED, ZipFile

from validate_docx import validate_docx


W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
XML = "http://www.w3.org/XML/1998/namespace"
XMLNS = "http://www.w3.org/2000/xmlns/"
PLACEHOLDER = re.compile(r"\{\{([\w.-]+)\}\}")
MAX_PACKAGE_BYTES = 512 * 1024 * 1024
MAX_XML_BYTES = 64 * 1024 * 1024


def xml(data):
    check_xml_bytes(data)
    return minidom.parseString(data)


def check_xml_bytes(data):
    if len(data) > MAX_XML_BYTES or b"<!DOCTYPE" in data.replace(b"\x00", b"").upper():
        raise ValueError("Unsupported XML size or DTD")


def children(node, namespace=None, name=None):
    return [
        child for child in node.childNodes
        if child.nodeType == Node.ELEMENT_NODE
        and (namespace is None or child.namespaceURI == namespace)
        and (name is None or child.localName == name)
    ]


def word(doc, tag, **attrs):
    prefix = doc.documentElement.prefix if doc.documentElement.namespaceURI == W else "w"
    if not prefix:
        prefix = "w"
    root = doc.documentElement
    if root.getAttributeNS(XMLNS, prefix) != W:
        root.setAttributeNS(XMLNS, "xmlns:" + prefix, W)
    element = doc.createElementNS(W, f"{prefix}:{tag}")
    for key, value in attrs.items():
        element.setAttributeNS(W, f"{prefix}:{key}", str(value))
    return element


def text_of(node):
    return "".join(child.data for child in node.childNodes if child.nodeType in (Node.TEXT_NODE, Node.CDATA_SECTION_NODE))


def set_text(node, value):
    while node.firstChild:
        node.removeChild(node.firstChild)
    node.appendChild(node.ownerDocument.createTextNode(value))
    node.setAttributeNS(XML, "xml:space", "preserve")


def append_word_text(run, value, tag="t"):
    """Convert literal line breaks and tabs to Word run children."""
    doc = run.ownerDocument
    for part in re.split(r"(\n|\t)", value.replace("\r\n", "\n").replace("\r", "\n")):
        if part in ("\n", "\t"):
            run.appendChild(word(doc, "br" if part == "\n" else "tab"))
        elif part:
            node = word(doc, tag)
            set_text(node, part)
            run.appendChild(node)


def styled_run(run, value, tag="t"):
    result = run.cloneNode(False)
    for style in children(run, W, "rPr"):
        result.appendChild(style.cloneNode(True))
    append_word_text(result, value, tag)
    return result


def visible_paragraphs(container):
    for paragraph in container.getElementsByTagNameNS(W, "p"):
        ancestor = paragraph.parentNode
        while ancestor is not None and ancestor is not container:
            if ancestor.namespaceURI == W and ancestor.localName in ("del", "moveFrom"):
                break
            ancestor = ancestor.parentNode
        if ancestor is container:
            yield paragraph


def simple_runs(paragraph):
    """Group adjacent direct text runs. Fields, drawings and other markup separate groups."""
    grouped = []
    group = []
    for child in children(paragraph):
        parts = children(child)
        if child.namespaceURI == W and child.localName == "r" and all(
            part.namespaceURI == W and part.localName in ("t", "rPr") for part in parts
        ):
            value = "".join(text_of(node) for node in children(child, W, "t"))
            if value:
                group.append((child, value))
        else:
            if group:
                grouped.append(group)
                group = []
    if group:
        grouped.append(group)
    return grouped


def span_indices(group, start, end):
    position = 0
    overlaps = []
    for node, value in group:
        stop = position + len(value)
        if position < end and stop > start:
            overlaps.append((node, value, max(0, start - position), min(len(value), end - position)))
        position = stop
    return overlaps


def data_text(value):
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        raise ValueError("Placeholder values must be JSON scalars")
    return str(value) if isinstance(value, str) else json.dumps(value, ensure_ascii=False, allow_nan=False)


def require_xml_text(value):
    if not isinstance(value, str) or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", value):
        raise ValueError("Text contains an invalid XML character")
    return value


def write_word_copy(source, output, format_copy):
    source = Path(source)
    output = Path(output)
    if source.resolve() == output.resolve() or output.exists() or output.is_symlink():
        raise ValueError("Output must be a new path distinct from the source")
    if source.suffix.lower() != ".docx" or output.suffix.lower() != ".docx":
        raise ValueError("Expected DOCX source and output paths")
    with tempfile.TemporaryDirectory(dir=output.parent, prefix=".zen-docx-") as scratch:
        staged = Path(scratch) / "output.docx"
        with ZipFile(source) as archive:
            entries = archive.infolist()
            names = archive.namelist()
            if (len(entries) > 10000 or len(set(names)) != len(names)
                    or sum(item.file_size for item in entries) > MAX_PACKAGE_BYTES):
                raise ValueError("DOCX package has duplicate entries or exceeds size limits")
            if any(name.startswith("_xmlsignatures/") for name in names):
                raise ValueError("Editing would invalidate an existing document signature")
            report, changed = format_copy(archive)
            with ZipFile(staged, "w", compression=ZIP_DEFLATED) as final:
                for entry in entries:
                    data = changed.pop(entry.filename) if entry.filename in changed else archive.read(entry)
                    if entry.filename.endswith((".xml", ".rels")):
                        check_xml_bytes(data)
                    final.writestr(entry, data)
                for name, data in changed.items():
                    final.writestr(name, data)
        check = validate_docx(staged)
        if not check["pass"]:
            raise ValueError("DOCX validation failed: " + json.dumps(check, ensure_ascii=False))
        with staged.open("rb") as prepared:
            with output.open("xb") as destination:
                try:
                    shutil.copyfileobj(prepared, destination)
                except OSError:
                    destination.close()
                    output.unlink(missing_ok=True)
                    raise
    return {**report, "output_path": str(output.resolve())}


def run_cli(action):
    try:
        print(json.dumps(action(), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False))
        return 1
    return 0
