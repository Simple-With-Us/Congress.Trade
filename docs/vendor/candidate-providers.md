# Candidate service providers

Services we have been offered or have noticed but do not use yet.  Nothing here is wired into the pipeline.  Before adopting one, run it on a sample of our hardest scanned filings and compare it against the current path.

## Document reading (PDF and scan to text)

Today most filings are read on our own server at no per-page cost:  `unpdf` pulls the PDF text layer and our parsers (`textPdf`, the House grid parser, `ogeText`, `senateHtml`) turn it into rows.  Paid reads are only for real scans, after local Tesseract OCR:  vision models through OpenRouter (Mistral OCR at about $2 per 1,000 pages, Gemini Flash, Grok, Claude Haiku) and LlamaParse.  A new provider could only replace that scanned tail.

### docs2md

- Site:  [docs2md.com](https://docs2md.com), trial app [app.docs2md.com](https://app.docs2md.com/?site=docs2md)
- Contact:  Bojan, bojan@docs2md.com (emailed Jay on 2026-12-08)
- What it does:  converts PDFs, including scans, to Markdown or JSON.
- Quoted price:  EUR 0.50 per 1,000 pages, against about $2 per 1,000 pages for Mistral OCR through OpenRouter.
- Free tier:  the first 100 pages are free.
- Status:  not evaluated.  Jay chose not to trial it now (2026-12-08) and asked to keep it on file.
- How to evaluate:  use the free 100 pages on a few scanned House PTRs and OGE 278-Ts that needed the paid path or a hand check, then compare row counts, dates, amounts and asset names against the published rows.
