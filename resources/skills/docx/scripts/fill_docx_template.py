#!/usr/bin/env python3
"""Fill Word placeholders and repeat styled detail rows in a new file."""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

from docx_editing import (
    PLACEHOLDER, W, append_word_text, children, data_text, require_xml_text, run_cli,
    simple_runs, span_indices, text_of, visible_paragraphs, write_word_copy, xml,
)


def values_from(mapping, prefix=""):
    if not isinstance(mapping, dict):
        raise ValueError("Expected an object of placeholder values")
    values = {}
    for key, value in mapping.items():
        full_key = prefix + key
        if isinstance(value, dict):
            values.update(values_from(value, full_key + "."))
        else:
            values[full_key] = require_xml_text(data_text(value))
    return values


def replace_in(container, fields, completed_rows=()):
    replaced = 0
    excluded = {paragraph for row in completed_rows for paragraph in visible_paragraphs(row)}
    for paragraph in visible_paragraphs(container):
        if paragraph in excluded:
            continue
        for group in simple_runs(paragraph):
            text = "".join(value for _, value in group)
            pending = {}
            for match in reversed(list(PLACEHOLDER.finditer(text))):
                if match[1] not in fields:
                    continue
                for index, (run, original, lo, hi) in enumerate(span_indices(group, *match.span())):
                    current = pending.get(run, original)
                    pending[run] = current[:lo] + (fields[match[1]] if index == 0 else "") + current[hi:]
                replaced += 1
            for run, value in pending.items():
                for node in children(run, W, "t"):
                    run.removeChild(node)
                append_word_text(run, value)
    return replaced


def paragraph_text(container):
    return "\n".join(
        "".join(text_of(node) for node in paragraph.getElementsByTagNameNS(W, "t"))
        for paragraph in visible_paragraphs(container)
    )


def repeat_rows(document, specification, fields, completed_rows):
    if not isinstance(specification, dict):
        raise ValueError("Each table rule must be an object")
    header = specification.get("header")
    marker = specification.get("row_placeholder")
    records = specification.get("rows")
    if not isinstance(records, list) or len(records) > 1000:
        raise ValueError("Each table rule needs up to 1000 detail rows")
    if isinstance(header, str):
        header = [header]
    if header is not None and (not isinstance(header, list) or not header
                               or not all(isinstance(item, str) and item.strip() for item in header)):
        raise ValueError("header must be a keyword or array of keywords")
    if marker is not None and (not isinstance(marker, str) or not PLACEHOLDER.fullmatch(marker)):
        raise ValueError("row_placeholder must be a complete placeholder such as {{item.name}}")
    if not header and not marker:
        raise ValueError("Specify header or row_placeholder for table selection")

    candidates = []
    for table in document.getElementsByTagNameNS(W, "tbl"):
        rows = children(table, W, "tr")
        if header and (not rows or any(term.casefold() not in paragraph_text(rows[0]).casefold() for term in header)):
            continue
        for row in rows:
            if row in completed_rows:
                continue
            text = paragraph_text(row)
            if (marker and marker in text) or (not marker and any(key.startswith("item.") for key in PLACEHOLDER.findall(text))):
                candidates.append((table, row))
    if len(candidates) != 1:
        raise ValueError("Table rule must identify one template row")
    table, row = candidates[0]
    if any(row.getElementsByTagNameNS(W, name) for name in (
        "drawing", "pict", "sdt", "bookmarkStart", "bookmarkEnd", "commentRangeStart", "commentRangeEnd",
        "commentReference", "vMerge", "ins", "del", "tbl"
    )):
        raise ValueError("Template row contains nested tables, merged rows, or markup with document-wide identities")
    replaced = 0
    for record in records:
        clone = row.cloneNode(True)
        for element in clone.getElementsByTagNameNS("*", "*"):
            for attr in list(element.attributes.values()):
                if attr.localName in ("paraId", "textId"):
                    element.removeAttributeNode(attr)
        replaced += replace_in(clone, {**fields, **values_from(record, "item.")})
        table.insertBefore(clone, row)
        completed_rows.add(clone)
    table.removeChild(row)
    return replaced, len(records)


def fill_docx(source, output, data):
    if not isinstance(data, dict):
        raise ValueError("Expected a JSON object")
    tables = data.get("tables", [])
    if not isinstance(tables, list) or len(tables) > 100:
        raise ValueError("tables must contain at most 100 table rules")
    fields = values_from({key: value for key, value in data.items() if key not in ("fields", "tables")})
    if "fields" in data:
        fields.update(values_from(data["fields"]))

    def edit_package(archive):
        replaced_count = table_rows_added = 0
        changed = {}
        unfilled = set()
        for name in archive.namelist():
            if not re.fullmatch(r"word/(document|header\w*|footer\w*)\.xml", name):
                continue
            part = xml(archive.read(name))
            added = total = 0
            completed_rows = set()
            if name == "word/document.xml":
                for spec in tables:
                    count, rows = repeat_rows(part, spec, fields, completed_rows)
                    total += count
                    added += rows
            total += replace_in(part, fields, completed_rows)
            unfilled.update(match[0] for match in PLACEHOLDER.finditer(paragraph_text(part)))
            if total or added or (name == "word/document.xml" and tables):
                changed[name] = part.toxml(encoding="utf-8")
            table_rows_added += added
            replaced_count += total
        return {
            "replaced_count": replaced_count,
            "table_rows_added": table_rows_added,
            "unfilled_placeholders": sorted(unfilled)
        }, changed

    return write_word_copy(source, output, edit_package)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("template", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("data", type=Path)
    args = parser.parse_args()
    return run_cli(lambda: fill_docx(args.template, args.output, json.loads(args.data.read_text(encoding="utf-8-sig"))))


if __name__ == "__main__":
    raise SystemExit(main())
