#!/usr/bin/env python3
"""Apply tracked edits and comments to a separate Word copy."""
from __future__ import annotations

import argparse
import json
import re
from datetime import datetime, timezone
from pathlib import Path

from docx_editing import (
    W, append_word_text, children, require_xml_text, run_cli, simple_runs, span_indices,
    styled_run, visible_paragraphs, word, write_word_copy, xml,
)


TYPES = "http://schemas.openxmlformats.org/package/2006/content-types"
RELS = "http://schemas.openxmlformats.org/package/2006/relationships"
COMMENTS_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"
COMMENTS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
DOCUMENT = "word/document.xml"
COMMENTS = "word/comments.xml"
DOC_RELS = "word/_rels/document.xml.rels"


def registration(archive):
    names = set(archive.namelist())
    types = xml(archive.read("[Content_Types].xml"))
    relationships = xml(archive.read(DOC_RELS)) if DOC_RELS in names else xml(
        f'<Relationships xmlns="{RELS}"/>'.encode()
    )
    comments = xml(archive.read(COMMENTS)) if COMMENTS in names else xml(f'<w:comments xmlns:w="{W}"/>'.encode())
    registries = (
        (types, TYPES, "Override", "PartName", "/" + COMMENTS, {"ContentType": COMMENTS_TYPE}),
        (relationships, RELS, "Relationship", "Type", COMMENTS_REL, {"Target": "comments.xml"}),
    )
    for doc, namespace, tag, key, value, attrs in registries:
        root = doc.documentElement
        entries = children(root, namespace, tag)
        matches = [entry for entry in entries if entry.getAttribute(key) == value]
        if len(matches) > 1:
            raise ValueError("Duplicate comments registrations")
        if matches:
            for name, expected in attrs.items():
                actual = matches[0].getAttribute(name)
                if actual != expected and not (name == "Target" and actual == "/" + COMMENTS):
                    raise ValueError("Conflicting comments part registration")
            if matches[0].getAttribute("TargetMode") not in ("", "Internal"):
                raise ValueError("External comments relationships are not supported")
            continue
        prefix = root.prefix
        entry = doc.createElementNS(namespace, f"{prefix}:{tag}" if prefix else tag)
        entry.setAttribute(key, value)
        for name, attr in attrs.items():
            entry.setAttribute(name, attr)
        if tag == "Relationship":
            ids = {item.getAttribute("Id") for item in entries}
            number = 1
            while "rId" + str(number) in ids:
                number += 1
            entry.setAttribute("Id", "rId" + str(number))
        root.appendChild(entry)
    if comments.documentElement.namespaceURI != W or comments.documentElement.localName != "comments":
        raise ValueError("Invalid comments.xml root")
    return comments, types, relationships


def find_target(paragraphs, target, selected, occurrence):
    matches = []
    for paragraph_index, paragraph in enumerate(paragraphs, 1):
        if selected is not None and paragraph_index != selected:
            continue
        for group in simple_runs(paragraph):
            text = "".join(value for _, value in group)
            for match in re.finditer(re.escape(target), text):
                matches.append((paragraph, span_indices(group, *match.span())))
    if not matches:
        raise ValueError("Target not found in editable paragraph text")
    if occurrence is None:
        if len(matches) != 1:
            raise ValueError("Target is ambiguous; supply paragraph or occurrence")
        return matches[0]
    if occurrence > len(matches):
        raise ValueError("Requested occurrence does not exist")
    return matches[occurrence - 1]


def rewrite_range(paragraph, spans, operation, replacement, identifier, next_id, metadata):
    doc = paragraph.ownerDocument
    first, first_text, start, _ = spans[0]
    last, last_text, _, end = spans[-1]
    pieces = []
    if start:
        pieces.append(styled_run(first, first_text[:start]))
    if operation == "comment":
        pieces.append(word(doc, "commentRangeStart", id=identifier))
        pieces.extend(styled_run(run, text[lo:hi]) for run, text, lo, hi in spans)
        pieces.append(word(doc, "commentRangeEnd", id=identifier))
        reference = word(doc, "r")
        reference.appendChild(word(doc, "commentReference", id=identifier))
        pieces.append(reference)
    else:
        deleted = word(doc, "del", id=identifier, **metadata)
        for run, value, lo, hi in spans:
            deleted.appendChild(styled_run(run, value[lo:hi], "delText"))
        pieces.append(deleted)
        if replacement:
            inserted = word(doc, "ins", id=next_id(), **metadata)
            inserted.appendChild(styled_run(first, replacement))
            pieces.append(inserted)
    if end < len(last_text):
        pieces.append(styled_run(last, last_text[end:]))
    for piece in pieces:
        paragraph.insertBefore(piece, first)
    for run, _, _, _ in spans:
        paragraph.removeChild(run)


def insert_at_paragraph_edge(paragraph, value, position, identifier, metadata):
    doc = paragraph.ownerDocument
    ins = word(doc, "ins", id=identifier, **metadata)
    runs = children(paragraph, W, "r")
    style = (runs[0] if position == "start" else runs[-1]) if runs else word(doc, "r")
    ins.appendChild(styled_run(style, value))
    if position == "start":
        first = next((child for child in children(paragraph) if child.localName != "pPr"), None)
        paragraph.insertBefore(ins, first)
    else:
        paragraph.appendChild(ins)


def parse_edits(source, output, edits, author, date):
    if isinstance(edits, dict):
        edits = edits.get("edits")
    if not isinstance(edits, list) or len(edits) > 1000:
        raise ValueError("Expected an array of up to 1000 edits")
    author = require_xml_text(author)
    if not author.strip() or len(author) > 255:
        raise ValueError("Author must contain 1–255 characters")
    parsed_date = datetime.fromisoformat(date.replace("Z", "+00:00")) if date else datetime.now(timezone.utc)
    if parsed_date.tzinfo is None:
        parsed_date = parsed_date.replace(tzinfo=timezone.utc)
    metadata = {"author": author, "date": parsed_date.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")}

    def edit_package(archive):
        document = xml(archive.read(DOCUMENT))
        body = document.getElementsByTagNameNS(W, "body")[0]
        paragraphs = list(visible_paragraphs(body))
        existing_parts = [
            document, *[xml(archive.read(name)) for name in archive.namelist()
                        if name == COMMENTS or re.fullmatch(r"word/(header|footer|footnotes|endnotes)\w*\.xml", name)]
        ]
        current_id = max(
            (int(value) for part in existing_parts for item in part.getElementsByTagNameNS(W, "*")
             if (value := item.getAttributeNS(W, "id")).isascii() and value.isdecimal()), default=-1
        )
        applied, missed = [], []
        revision_count = comment_count = 0
        comment_parts = None

        def next_id():
            nonlocal current_id
            current_id += 1
            return current_id

        for index, edit in enumerate(edits, 1):
            if not isinstance(edit, dict):
                missed.append({"index": index, "target": None, "reason": "Edit must be an object"})
                continue
            target = edit.get("target", "")
            operation = edit.get("op", edit.get("type"))
            selected = edit.get("paragraph")
            occurrence = edit.get("occurrence")
            entry = {"index": index, "target": target, "op": operation}
            try:
                target = require_xml_text(target)
                for key, value in (("paragraph", selected), ("occurrence", occurrence)):
                    if value is not None and (type(value) is not int or value < 1):
                        raise ValueError(key + " must be a positive integer")
                if operation == "replace":
                    value = require_xml_text(edit.get("replacement"))
                    if not target:
                        position = edit.get("position", "end")
                        if not value or selected is None or selected > len(paragraphs) or position not in ("start", "end"):
                            raise ValueError("Pure insertion needs nonempty replacement, valid paragraph, and start/end position")
                        insert_at_paragraph_edge(paragraphs[selected - 1], value, position, next_id(), metadata)
                        revision_count += 1
                    else:
                        paragraph, spans = find_target(paragraphs, target, selected, occurrence)
                        rewrite_range(paragraph, spans, operation, value, next_id(), next_id, metadata)
                        revision_count += 1 + bool(value)
                elif operation == "comment":
                    value = require_xml_text(edit.get("comment", edit.get("text")))
                    if not value.strip() or not target:
                        raise ValueError("Comments need both target and comment text")
                    paragraph, spans = find_target(paragraphs, target, selected, occurrence)
                    if comment_parts is None:
                        comment_parts = registration(archive)
                    comments = comment_parts[0]
                    identifier = next_id()
                    rewrite_range(paragraph, spans, operation, value, identifier, next_id, metadata)
                    node = word(comments, "comment", id=identifier, **metadata)
                    line = word(comments, "p")
                    run = word(comments, "r")
                    append_word_text(run, value)
                    line.appendChild(run)
                    node.appendChild(line)
                    comments.documentElement.appendChild(node)
                    comment_count += 1
                else:
                    raise ValueError("Unsupported edit operation")
                applied.append(entry)
            except ValueError as error:
                missed.append({**entry, "reason": str(error)})

        changed = {DOCUMENT: document.toxml(encoding="utf-8")} if applied else {}
        if comment_parts is not None:
            for name, part in zip((COMMENTS, "[Content_Types].xml", DOC_RELS), comment_parts):
                changed[name] = part.toxml(encoding="utf-8")
        return {
            "applied": applied, "missed": missed, "revision_count": revision_count, "comment_count": comment_count
        }, changed

    return write_word_copy(source, output, edit_package)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("edits", type=Path)
    parser.add_argument("--author", default="Zen AI")
    parser.add_argument("--date", help="ISO 8601 timestamp")
    args = parser.parse_args()
    return run_cli(lambda: parse_edits(
        args.source, args.output, json.loads(args.edits.read_text(encoding="utf-8-sig")), args.author, args.date
    ))


if __name__ == "__main__":
    raise SystemExit(main())
