import { optionalPythonPackages, packagePattern } from '@main/services/python/ManagedPythonPackages'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'

import { DOCUMENT_STYLE_MODES, DOCUMENT_TYPE_SUGGESTIONS, VISUAL_STYLE_IDS } from './assistantDocumentStyles'
import { reviewRule } from './assistantVisualReview'

export const NAVIGATE_TOOL: Tool = {
  name: 'navigate',
  description: 'Navigate Zen AI to a specific page. Refer to the route table in your skills for available paths.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'The route path to navigate to, e.g. /settings/provider, /settings/mcp/servers'
      },
      query: {
        type: 'object',
        description: 'Optional URL query parameters, e.g. { "id": "anthropic" }',
        additionalProperties: { type: 'string' }
      }
    },
    required: ['path']
  }
}

export const DIAGNOSE_TOOL: Tool = {
  name: 'diagnose',
  description:
    'Read Zen AI runtime state for troubleshooting. Use this to inspect app info, provider config, connectivity, logs, and MCP server status.',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['info', 'providers', 'health', 'logs', 'errors', 'mcp_status', 'read_source', 'config', 'python'],
        description:
          'info: app version/paths/system. providers: list configured providers. health: test provider connectivity (cached 30s). logs: read recent log entries. errors: extract only ERROR/WARN entries from logs. mcp_status: check MCP server states. read_source: read a source file (read-only). config: read user settings. python: inspect the Zen AI managed Python runtime.'
      },
      provider_id: {
        type: 'string',
        description: 'Provider ID for the health action'
      },
      lines: {
        type: 'number',
        description: 'Number of log lines to return (default 50, max 500)'
      },
      file_path: {
        type: 'string',
        description: 'Relative file path for read_source action, e.g. src/main/services/MCPService.ts'
      }
    },
    required: ['action']
  }
}

export const INSPECT_PPTX_TEMPLATE_TOOL: Tool = {
  name: 'inspect_pptx_template',
  description:
    'Inspect an editable PPTX template before planning a new-topic deck. Returns deck-level design language, rhythm and density targets plus each source page archetype, capacity, arrangement, media requirements, chart type, and safe text-density range. Call this internally for native-template requests; preserve the visual language while selecting, recomposing, or avoiding source layouts according to the new content. Do not ask the user to provide page mappings or engineering constraints.',
  inputSchema: {
    type: 'object',
    properties: {
      render_reference_preview: {
        type: 'boolean',
        description:
          'Build mode: save reference thumbnails and candidate logo/background assets for HTML deck creation.'
      },
      file_path: {
        type: 'string',
        description: 'Authorized source .pptx path inside the current workspace or allowed user directory.'
      }
    },
    required: ['file_path']
  }
}

export const CREATE_FILE_TOOL: Tool = {
  name: 'create_file',
  description: `Create a valid common output file using Zen AI's built-in document generator.
Use this for user-requested MD/TXT/CSV/DOCX/XLSX/PPTX/PDF output before improvising Python or shell scripts.
It is designed for reliable basic documents, spreadsheets, slides, and text files without requiring pandas, python-docx, openpyxl, python-pptx, or system Python.
For advanced spreadsheets, pass a structured workbook definition with sheets, formulas, filters, freezes, conditional formats, and charts. For PDFs, markdown-like headings, lists, and pipe tables are laid out with pagination. For an exact page count, use pdf_pages with one nonempty Markdown string per intended page and expected_pages; headings alone do not start pages. Page-count mismatch fails before any file is saved. Do not repeatedly generate numbered PDFs with guessed pagination.
For unsupported document features, explain the limitation or use an approved dependency only when truly required.
The output path must be inside an allowed user/workspace location. The tool creates parent folders and returns verification metadata.`,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description:
          'Absolute or relative output path, e.g. "report.docx" or "C:\\\\Users\\\\name\\\\Desktop\\\\report.docx".'
      },
      format: {
        type: 'string',
        enum: ['md', 'txt', 'csv', 'docx', 'xlsx', 'pptx', 'pdf'],
        description: 'Optional file format. If omitted, the format is inferred from file_path extension.'
      },
      title: {
        type: 'string',
        description: 'Optional title used by DOCX/PPTX/PDF output.'
      },
      content: {
        type: 'string',
        description:
          'Main text or markdown-like content. For CSV/XLSX this may be comma/tab/newline separated when rows are not provided.'
      },
      pdf_pages: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: { type: 'string', minLength: 1 },
        description:
          'PDF only. One nonempty Markdown string per intended physical page, e.g. ["# Overview\\nProject details", "# Final budget\\n700 yuan"]. Use instead of content. Each entry starts a new page; overflow is rejected by the page-count check, so shorten or redistribute content instead of padding or retrying unchanged.'
      },
      expected_pages: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        description:
          'PDF or DOCX. Exact physical page count checked before saving. DOCX requires an installed Office renderer and cannot skip render validation. Defaults to pdf_pages.length for PDF page arrays. A standalone <!-- pagebreak --> line inserts an explicit break in PDF/DOCX; headings do not force pages.'
      },
      visual_style: {
        type: 'string',
        enum: [...VISUAL_STYLE_IDS],
        description:
          'Document-level visual style. Omit to infer it from the topic, audience, document_type, title, and content. When pptx_style_reference is supplied, the reference determines the PPTX layout language and this field is ignored. Applies consistently across the whole PPTX, DOCX, or PDF instead of rotating unrelated colors.'
      },
      document_type: {
        type: 'string',
        description: `Semantic document archetype used for structure and automatic style selection. PPTX examples: ${DOCUMENT_TYPE_SUGGESTIONS.pptx.join(', ')}. DOCX examples: ${DOCUMENT_TYPE_SUGGESTIONS.docx.join(', ')}. PDF examples: ${DOCUMENT_TYPE_SUGGESTIONS.pdf.join(', ')}.`
      },
      style_mode: {
        type: 'string',
        enum: [...DOCUMENT_STYLE_MODES],
        description:
          'Overall rendering mode. auto follows the selected style; light is screen-friendly; dark is presentation/PDF oriented; print is grayscale and print-friendly. DOCX keeps a light editable page even when a dark style family is selected.'
      },
      brand_theme: {
        type: 'object',
        description:
          'Optional brand color override: { name?, primary_color?, secondary_color?, accent_color? }. Colors use six-digit hex, with or without #. Brand colors override the selected style while preserving its layout language.',
        properties: {
          name: { type: 'string' },
          primary_color: { type: 'string' },
          secondary_color: { type: 'string' },
          accent_color: { type: 'string' }
        }
      },
      pptx_style_reference: {
        type: 'object',
        description:
          'Optional approximate PPTX or slide-screenshot style reference: { file_path, slide_number? }. A PPTX reference leads palette, fonts, design language, page archetypes, light/dark rhythm, media density, chart cadence, information density, and layout diversity; slide_number emphasizes one page without replacing whole-deck rhythm. A screenshot also contributes composition bias, spatial rhythm, edge/texture character, approximate photographic coverage, image treatment, and surface treatment, but cannot recover exact fonts, icons, coordinates, masters, or editable source objects. Image-heavy PPTX references require enough distinct topic-relevant local assets plus image_asset_id assignments. PPTX composition similarity below 70/100 or severe cadence/diversity/density loss blocks delivery; screenshot design-language similarity is reported for rendered review. Use pptx_template edit-copy/new-deck only when the user expects native page geometry or object preservation; colloquial use of the word template may still be visual guidance.',
        properties: {
          file_path: { type: 'string' },
          slide_number: {
            type: 'integer',
            minimum: 1,
            description: 'Optional 1-based slide number for a .pptx reference. Omit to aggregate up to 12 slides.'
          }
        },
        required: ['file_path']
      },
      pptx_template: {
        type: 'object',
        description:
          "Optional PPTX template or design-language reuse. A terse user request naming a source template and a new topic is complete: call inspect_pptx_template internally, extract its design language and density targets, author a new-topic storyline, then choose the strategy automatically. Use edit-copy for selected-page edits, new-deck when source page structures fit the new story, and adaptive-design when the source is mainly a visual reference or several required page semantics do not fit its layout inventory. Preserve the source's overall visual beauty rather than mechanically copying its old content structure. Infer output name, page mapping, media replacement, source protection, validation, and retry defaults without follow-up prompting. A new-deck slide image_asset_id replaces that source slide's dominant picture while preserving its original crop and bounds.",
        properties: {
          file_path: { type: 'string' },
          mode: {
            type: 'string',
            enum: ['edit-copy', 'new-deck', 'adaptive-design'],
            description:
              'edit-copy preserves all source slides; new-deck reuses native source pages; adaptive-design extracts visual language and generates content-fit layouts without forcing source geometry.'
          },
          source_slide_number: {
            type: 'integer',
            minimum: 1,
            description: 'Default 1-based template slide used by new-deck when a slide does not override it.'
          },
          target_slide_number: {
            type: 'integer',
            minimum: 1,
            description: 'Default 1-based source slide edited by edit-copy when one slide update is supplied.'
          },
          shape_replacements: {
            type: 'array',
            maxItems: 64,
            description:
              'Optional exact text-shape replacements: [{ slide_number?, shape_name?, find_text?, text }]. Match by shape name, existing visible text, or both.',
            items: {
              type: 'object',
              properties: {
                slide_number: { type: 'integer', minimum: 1 },
                shape_name: { type: 'string' },
                find_text: { type: 'string' },
                text: { type: 'string' }
              },
              required: ['text']
            }
          }
        },
        required: ['file_path', 'mode']
      },
      render_validation: {
        type: 'string',
        enum: ['auto', 'required', 'skip'],
        description:
          'Visual validation policy. auto renders PDFs and uses LibreOffice for Office files when available; required also attempts Microsoft Office on Windows and fails if rendering cannot be completed; skip records that visual validation was skipped.'
      },
      rows: {
        type: 'array',
        description: 'Optional table rows for CSV/XLSX. Each row is an array of cell values.',
        items: {
          type: 'array',
          items: {
            type: ['string', 'number', 'boolean', 'null']
          }
        }
      },
      workbook: {
        type: 'object',
        description:
          'Advanced XLSX definition. Use { creator?, sheets: [{ name, rows, header_rows?, freeze_rows?, freeze_columns?, auto_filter?, column_widths?, merges?, conditional_formats?, charts? }] }. rows is TWO-dimensional, including the header: [["Item","Amount"],["Materials",120],["Total",{formula:"SUM(B2:B2)",result:120}]]. Never use a flat header array. Formula cells require explicitly calculated { formula, result, style? }, including real zero results; never substitute zero for missing calculations. Styles include decimal (2 decimals), currency (grouped 2 decimals, specify currency in header), date (numeric Excel 1900-system serial), percent, integer and wrap. Chart series must include cached categories and numeric values; max 4 charts per sheet.',
        additionalProperties: true
      },
      assets: {
        type: 'array',
        maxItems: 24,
        description:
          'Local image assets for DOCX/PPTX/PDF. Each item is { id, file_path, alt_text? }. Reference an asset in DOCX/PDF content as ![Alt](asset:id), or from a PPTX slide with image_asset_id.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            file_path: { type: 'string' },
            alt_text: { type: 'string' }
          },
          required: ['id', 'file_path']
        }
      },
      slides: {
        type: 'array',
        description: 'Optional slide definitions for PPTX. If omitted, content is split into basic slides.',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            left_title: { type: 'string', description: 'Left comparison heading' },
            right_title: { type: 'string', description: 'Right comparison heading' },
            subtitle: { type: 'string' },
            layout: {
              type: 'string',
              enum: [
                'cover',
                'agenda',
                'section',
                'insight',
                'cards',
                'process',
                'timeline',
                'network',
                'matrix',
                'schedule',
                'route',
                'comparison',
                'metric',
                'chart',
                'image',
                'quote',
                'summary'
              ],
              description:
                'Semantic composition. network uses node | detail, matrix uses quadrant | detail, schedule uses time | event: detail, and route uses stop | milestone: detail.'
            },
            image_asset_id: {
              type: 'string',
              description: 'ID of an item in assets. The slide uses an image-safe layout and embeds the media.'
            },
            template_slide_number: {
              type: 'integer',
              minimum: 1,
              description:
                'For pptx_template new-deck, the preferred 1-based source slide. Inspect the template first and match the new slide semantics and item count; the generator may remap an unsafe choice to a compatible page.'
            },
            target_slide_number: {
              type: 'integer',
              minimum: 1,
              description: 'For pptx_template edit-copy, the 1-based source slide updated by this slide definition.'
            },
            preserve_content: {
              type: 'boolean',
              description:
                'For pptx_template new-deck only. Copies the selected source slide content unchanged while preserving its native layout, relationships, and media. Cannot be combined with shape replacements on that output slide.'
            },
            takeaway: { type: 'string' },
            visual: { type: 'string' },
            accent: {
              type: 'string',
              enum: ['blue', 'green', 'amber', 'purple', 'cyan', 'coral', 'red', 'slate']
            },
            bullets: {
              type: 'array',
              items: { type: 'string' }
            },
            notes: { type: 'string' }
          }
        }
      }
    },
    required: ['file_path']
  }
}

export const VALIDATE_FILE_TOOL: Tool = {
  name: 'validate_file',
  description:
    'Check final DOCX, PPTX, XLSX, PDF or self-contained HTML/3D/SVG (offline, console, screenshot and drag check) without regenerating, changing or publishing it. Reuse generator verification for unchanged files. After script edits, validate the returned working copy here. For exact Word page counts pass expected_pages; this requires actual Office rendering. Use render_validation: required for layout-critical DOCX/PPTX. Never guess LibreOffice paths or improvise Word COM commands. Structural/render checks do not establish factual correctness or perfect visual design. Unavailable required rendering and unmet requirements are reported as failures, not success. ' +
    reviewRule,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'Existing authorized file path; never a directory.' },
      expected_pages: { type: 'integer', minimum: 1, maximum: 100, description: 'Exact PDF or DOCX physical pages.' },
      expected_slides: { type: 'integer', minimum: 1, maximum: 100, description: 'Exact PPTX slide count.' },
      render_validation: { type: 'string', enum: ['auto', 'required', 'skip'], default: 'auto' }
    },
    required: ['file_path']
  }
}

export const PRESENT_FILES_TOOL: Tool = {
  name: 'present_files',
  description: `Register final user-facing files that were created by a script, shell command, browser download, or advanced Skill workflow so Zen AI can show quick-open file cards.
create_file already returns file cards. Ordinary calls append other final outputs. After regenerating, renaming or selecting outputs, call with final:true and the COMPLETE final list for this user turn, including files made by create_file. This replaces the turn's intermediate shortcuts, not files on disk or earlier turns. Never delete or rename files merely to hide intermediate cards.
Only include final deliverables requested by the user. Do not include source attachments, temporary files, caches, validation artifacts, or internal working files.
Every path must point to an existing file inside an allowed workspace/user location. Supported Office/PDF/text files receive bounded format/content checks; malformed or empty supported files are rejected. Other formats and oversized files are existence-only, not content-verified. Inspect verification_scope and warnings before claiming success; these checks do not guarantee factual accuracy, formula recalculation or visual quality. Run applicable Skill feature validators first.
When the user needs to open a project or output folder, include that existing directory too; it will become a persistent folder shortcut. Do not register unrelated directories.`,
  inputSchema: {
    type: 'object',
    properties: {
      final: {
        type: 'boolean',
        description:
          'Default false (append). True publishes the complete final list for this user turn, replacing intermediate shortcuts. Include every final deliverable, including create_file outputs.'
      },
      file_paths: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: { type: 'string' },
        description: 'Absolute or workspace-relative paths of final user-facing files, in preferred display order.'
      }
    },
    required: ['file_paths']
  }
}

export const PYTHON_EXECUTE_TOOL: Tool = {
  name: 'python_execute',
  description: `Execute Python with Zen AI's private managed CPython runtime.
Use it for data cleaning, analysis, chart preparation, complex transformations, and bundled Skill scripts. The runtime is isolated from the user's system Python and includes the standard productivity package set.
For webpage reading use read_webpage, and read_paper for public PDFs. BeautifulSoup/bs4 is not bundled; custom HTML parsing can use Python's standard-library html.parser. Do not probe/install parsers or retry HTTP 403/404 through Python.
Do not run pip, uv, conda, package installers, shell commands, desktop automation, or destructive file operations from this tool. Use create_file for ordinary Office generation and ocr_file for OCR.
The working directory must be inside an allowed workspace/user folder. Omit working_directory to use the authorized workspace automatically. Use supplied absolute input/output paths unchanged; do not switch to the application's install directory or a parent project directory to shorten paths. If a directory is rejected, correct it or omit working_directory, never widen permissions.`,
  inputSchema: {
    type: 'object',
    properties: {
      packages: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        uniqueItems: true,
        items: { type: 'string', pattern: packagePattern.source.replaceAll('a-z', 'a-zA-Z'), maxLength: 128 },
        description:
          'Optional PyPI wheels by name or exact numeric ==version. Requires approval. Use names only for pinned packages: ' +
          optionalPythonPackages.join(', ')
      },
      code: {
        type: 'string',
        description: 'Python source code to execute. Provide code or script_path, not both.'
      },
      script_path: {
        type: 'string',
        description: 'Optional path to an authorized bundled/workspace .py script.'
      },
      arguments: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string' },
        description: 'Arguments passed to script_path. Not used with inline code.'
      },
      working_directory: {
        type: 'string',
        description:
          'Optional existing absolute or workspace-relative directory inside an allowed root. Omit to use the authorized workspace for both inline code and script_path. Script arguments containing relative file paths resolve from that workspace. Specify a different authorized directory only when the script explicitly requires it.'
      },
      timeout_ms: {
        type: 'number',
        minimum: 1000,
        maximum: 300000,
        description: 'Execution timeout in milliseconds. Defaults to 120000 and is capped at 300000.'
      }
    }
  }
}

export const OCR_FILE_TOOL: Tool = {
  name: 'ocr_file',
  description: `Recognize text in a local image or scanned PDF with Zen AI's hybrid OCR.
For 1-4 user-attached ordinary images when only answering questions, prefer native image reading. Use ocr_file for scanned PDFs, batch images, or when saving extracted text to disk (.txt/.md).
Do not install or improvise a Python OCR package. Mode guide: use default mode='auto' for ordinary plain text (runs local OCR first and upgrades low-quality or layout-risk pages to vision when authorized); pass mode='accurate' for tables, invoices, financial statements, mathematical formulas, handwriting, multi-column layouts, or charts; pass mode='fast' (or explicit provider='system'|'tesseract') for strictly zero-network local-only OCR.
Simplified Chinese and English are enabled by default; request zh-tw explicitly for Traditional Chinese.
For PDFs, pages are rendered in bounded batches (up to 50 pages per call, cloud vision capped at 20 unique pages per call) with per-page error isolation. Check remaining_pages if partial due to budget. Input and optional output paths must be inside allowed workspace/user folders.`,
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'Absolute or workspace-relative path to an image or PDF.'
      },
      mode: {
        type: 'string',
        enum: ['auto', 'fast', 'accurate'],
        default: 'auto',
        description:
          'Recognition mode. auto (default) runs local OCR first and upgrades low-quality or table/formula/layout-risk pages when cloud vision is authorized; fast forces zero-network local-only OCR; accurate prefers single-turn vision extraction with per-page local fallback.'
      },
      provider: {
        type: 'string',
        enum: ['auto', 'system', 'tesseract'],
        default: 'auto',
        description:
          'Local OCR provider. Explicit system or tesseract forces zero-network local-only OCR; auto quality-checks system OCR and falls back to Tesseract or authorized vision as configured by mode.'
      },
      languages: {
        type: 'array',
        items: { type: 'string', enum: ['zh-cn', 'zh-tw', 'en-us'] },
        description:
          'Recognition languages. Defaults to simplified Chinese and English; add zh-tw for Traditional Chinese.'
      },
      pages: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        maxItems: 50,
        description: 'Optional 1-based PDF page numbers. When omitted, the first max_pages pages are processed.'
      },
      max_pages: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 20,
        description: 'Maximum number of PDF pages processed in one call.'
      },
      output_path: {
        type: 'string',
        description: 'Optional .txt or .md path for the full OCR text.'
      }
    },
    required: ['file_path']
  }
}
