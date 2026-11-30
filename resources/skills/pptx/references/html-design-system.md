# HTML design system for editable PPTX

## Page structure

- Use a complete, static UTF-8 HTML document with one `.slide` section per PowerPoint page.
- Start with an audience, a decision or action, and a single message for each slide.
- Make section order match the planned narrative. Keep body padding and inter-slide gaps outside slide roots.
- Give each page independent positioning so individual sections can be revised and exported again.

```css
* { box-sizing: border-box; }

.slide {
  width: 1920px;
  height: 1080px;
  flex: none;
  position: relative;
  overflow: hidden;
  font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
}
```

- Measure the 1920×1080 canvas in CSS pixels. Keep essential text and assets inside the page.
- Start with 72–96 px horizontal margins and 52–72 px vertical margins. Match margins across pages in a series.
- Use the same outer alignment for headings and detailed content. Add breathing room around the most important information.

## Copy and typography

- Start with 44–64 px for headlines, 24–32 px for body copy and 16–20 px for short supporting labels.
- Set weights and line heights explicitly. Use a line height around 1.2 for headings and 1.4–1.55 for body copy.
- Be conservative with Chinese line lengths. Give each title, metric and short badge extra horizontal room.
- Reserve single-line treatment for short text. Give multiline explanations a clear measure and sufficient height.
- Group related points with spacing. Break long evidence into continuation slides or move background detail into speaker notes.
- Use the same number formatting and units across charts, tables and text.

## CSS that exports predictably

- Use plain CSS backgrounds, grid, flexbox, borders and simple absolute positioning.
- Avoid `background-clip: text`, `backdrop-filter` over text and CSS 3D transforms.
- Use `display: inline-flex` for badges with deliberate side padding, center alignment and short labels.
- Use solid fills or simple gradients with adequate text contrast. Keep background imagery separate from editable text.
- Set image dimensions and crop intentionally. Prefer meaningful assets linked from within the authorized workspace.
- Use local styles, fonts and images. Remote URLs and page scripts are blocked.
- Treat supplied screenshots as visual references. Rebuild their useful layout, typography and color cues for the new material.
- Reuse a logo or branded background from inspected reference assets only when it belongs in the new deck.

## Data and visuals

- Use an inline `<svg viewBox="…">` with an explicit `font-family` for a chart, architecture diagram or process flow.
- Set SVG width and height to fit the composition. Label values and axes inside the viewBox and preserve adequate contrast.
- Put essential values and conclusions in nearby HTML text if the viewer needs to edit those figures in PowerPoint.
- Use a native HTML `<table>` with `<thead>` and `<tbody>` for structured data. Set widths, padding and row rhythm explicitly.
- Keep editable text in normal HTML. Avoid rendering the whole slide, table, or paragraph as an image.
- Use slide-level `data-pptx-notes` for speaker notes. For longer notes use a nested `<template data-pptx-notes>`.

```html
<section class="slide" data-pptx-notes="Explain which channel drove the increase.">
  <h1>Customer retention reached 84%</h1>
  <table>
    <thead><tr><th scope="col">Quarter</th><th scope="col">Retention</th></tr></thead>
    <tbody><tr><td>Q3</td><td>84%</td></tr></tbody>
  </table>
</section>
```

## Restrained palette examples

Choose one palette or adapt the reference brand colors. Use the accent for a conclusion, data highlight or action.

| Direction | Background | Text | Supporting color | Accent |
| --- | --- | --- | --- | --- |
| Dark technology launch | `#0B1220` | `#F1F5F9` | `#9BAAC2` | `#38BDF8` |
| Warm consulting | `#FAF8F4` | `#24302C` | `#E7E0D3` | `#20604E` |
| Swiss minimalist white | `#FFFFFF` | `#181818` | `#D7D7D7` | `#C82E2E` |
| Deep blue finance | `#102440` | `#F5F8FC` | `#A5B7CE` | `#62D2BA` |
| Bright education | `#FFF9EC` | `#24263F` | `#DDDFF5` | `#3254B7` |

Select a readable foreground for each colored surface. Keep accent, divider, card and background roles consistent.

## Composition across pages

- Use a cover to establish the topic and tone with one strong focal point.
- Use a Bento grid to compare a few related signals with deliberate hierarchy among cards.
- Place an evidence chart next to the conclusion it supports.
- Draw a left-to-right or top-to-bottom flow for system layers, dependencies and handoffs.
- Use a four-quadrant layout when two meaningful dimensions determine the comparison.
- Use a roadmap for phases with dates, ownership and deliverables.
- Rotate adjacent compositions as the content changes. Repeat a layout deliberately for directly comparable pages.
- Keep repeated section labels, folios and brand marks on consistent anchors.

## Preview and export

1. Save the source in `.zen-slides/<slug>.html` with local asset paths.
2. Call `preview_html_slides` and review every page's audit and the numbered contact sheet. Use native `read` on `preview_image_path` in Code Mode when the model supports vision.
3. Check body clipping, alignment, asset visibility, chart labels and whitespace. Use the text audit alone when image reading is unavailable. Correct the slides with actionable issues.
4. Export using `export_html_to_pptx`. Check slide count, requested editable structures and verification. Deliver the final PPTX using `present_files`.
