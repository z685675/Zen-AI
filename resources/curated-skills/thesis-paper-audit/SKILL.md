---
name: thesis-paper-audit
description: 中英文论文与学位论文全面审核专家：支持 Word/PDF/LaTeX 的格式排版检查、GB/T 7714 与 APA/IEEE 引文双向核对及防假文献验真、表文数据与统计自洽审计、同组论文离线互查与自查重，并输出带 Word 原生批注的审阅副本与分级体检报告。
tags: [academic, thesis, paper, audit, review, citation, plagiarism, statistics, 论文, 审核, 查重, 引文, 格式, 学位论文, 审稿]
---

# 中英文论文合规与学术审核专家（Thesis & Paper Audit）

面向中文硕博学位论文、中文核心期刊稿与英文 SCI/SSCI/IEEE/APA 学术论文，执行**「确定性脚本实算 + 学术逻辑复核 + 原生批注交付」**的端到端审阅。

## 零妥协原则与隐私边界

1. **先跑脚本、后下结论**：凡涉及格式排版、图表编号、引文对账、算术/统计复算、文本重合度，**必须先运行 `scripts/` 下的确定性 Python 审计脚本**，禁止凭肉眼猜测伪造问题或漏报硬伤。
2. **未发表手稿保密**：未获用户明确同意，禁止将论文正文大段原文发送到任何外部接口。在线引文验真（`--verify-online`）**仅**提取公开文献的标题、DOI、年份与第一作者去 Crossref / OpenAlex 核验。
3. **查重边界诚实告知**：本地脚本可精准完成**单篇自重复检测**与**课题组/历届论文文件夹互查**，必要时对疑似段落做公开源抽检，但**绝不冒充知网（CNKI）、万方、维普或 Turnitin/iThenticate 官方查重率**，交付报告中必须显式声明范围。
4. **绝不擅改原稿数据**：所有修改意见以新副本（Word 原生批注/修订）和审核报告形式交付，原始实验数据、统计结论与作者原稿保持原样。

## 标准审核流程（中英文自适应）

### 第 1 步：确定审阅范围与目标规范
- 识别文件类型（`.docx` / `.pdf` / `.tex` + `.bib` / 多篇论文文件夹）与语言（中文学位论文 / 中文期刊 / 英文 SCI·SSCI·IEEE·APA / 中英双语）。
- 若用户额外提供了学校/期刊格式要求文档，先提炼核心规则（字体、字号、行距、引文体例、摘要字数、三线表要求）生成临时 `--rules rules.json` 传入脚本；否则按 `references/bilingual-standards.md` 默认标准执行。

### 第 2 步：运行四大确定性审计脚本（通过 `mcp__assistant__python_execute`）
全部脚本仅依赖内置 Python 标准库与预装 `python-docx` / `pymupdf` / `pypdf` / `requests`，无需额外装包：

1. **格式与排版 XML 体检**：
   `scripts/audit_format.py <paper_path> --lang auto [--style gb7714|apa|ieee] [--rules rules.json] --json format_report.json`
   检查标题跳级与编号断层、图表编号连贯性与正文交叉引用断链、Word 三线表边框、正文字体/字号/行距突变、中英文摘要/关键词、标点混用与残留占位符（`TBD`/`XXX`/`待补充`）。
2. **引文双向核对与防假文献验真**：
   `scripts/audit_citations.py <paper_path> [--bib refs.bib] --style auto [--verify-online] --json citation_report.json`
   提取正文引用（`[1]`、`[2-5]`、`(Smith, 2023)`、`(张三等, 2022)`、`\cite{}`）与参考文献列表双向对账（漏引、多引、跳号、顺序错乱、重复条目），校验 GB/T 7714-2015 / APA 7 / IEEE 体例；开启 `--verify-online` 时通过 Crossref + OpenAlex 逐字段核验 DOI/标题/年份/作者，专门识别 AI 编造或拼接的假文献。
3. **表格算术与统计学自洽审计**：
   `scripts/audit_data_stats.py <paper_path> --json stats_report.json`
   自动复算表格合计行/列、百分比是否等于 100%、同列小数位一致性；内置纯 Python `statcheck` 复算 $t / F / \chi^2 / r / z$ 与自由度对应的精确 $p$ 值，标出报告 $p$ 值矛盾、决策方向翻转、`p=0.000`、`p>1`、`|r|>1` 以及样本量 $n/N$ 冲突。
4. **本地自查重与课题组批量互查**：
   `scripts/audit_similarity.py <paper_or_folder> [--corpus <past_papers_dir>] --json similarity_report.json`
   计算单篇内部章节自重复与多篇论文间的句子/段落级重合度，定位具体重合片段与段落编号。

### 第 3 步：学术逻辑与论断-证据复核（借鉴 K-Dense Peer Review 框架）
结合脚本输出与原文精读，补充 AI 擅长的深层学术审阅（详见 `references/bilingual-standards.md`）：
- **论断-证据对照矩阵（Claim–Evidence Matrix）**：逐项核查核心结论的方向、幅度、显著性与局限是否真的得到对应图表/统计结果支撑，标出过度外推或因果夸大。
- **方法与可复现性**：样本纳入/排除标准、对照组、多重检验校正（Bonferroni/FDR）、数据与代码可得性、伦理/利益冲突声明。
- **图表与正文数值一致性**：对脚本抽出的关键表格数值与正文叙述交叉核对，揪出“正文写 `p=0.03`、表里写 `p=0.08`”类硬伤。

### 第 4 步：教授友好型交付（两件套）
交付模板与分级标准见 `references/review.md`：
1. **分级审核体检报告**（Markdown / Excel `.xlsx`）：按 `P0 学术硬伤（假文献/统计矛盾/严重重合/表文冲突）` → `P1 引文漏错与方法漏洞` → `P2 格式排版与语言润色` 排序，每条带精确位置、实算证据与修改建议。
2. **Word 原生批注审阅副本**（当原稿为 `.docx` 且用户需要批改稿时）：调用 `$docx` 的 `revise_docx.py`，把关键问题以原生 Word 批注（Comments）或修订（Track Changes）精准挂在对应句子上输出 `*_审阅批注版.docx`，绝不覆盖原稿。
