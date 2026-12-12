/**
 * Converts MiniCPM-OCR Markdown + LaTeX output into clean semantic HTML with KaTeX math
 * for Foliate's reflowable reader sections.
 */

import { tokenizeMathText } from './ai-latex-renderer.js'

const escapeHtml = str => String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const renderInlinePlain = text => {
    let html = escapeHtml(text)
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>')
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    return html
}

const renderMathHtml = (tex, displayMode) => {
    const cleanTex = tex.trim()
    const katex = globalThis.katex
    let rendered
    if (katex?.renderToString) {
        try {
            rendered = katex.renderToString(cleanTex, {
                displayMode,
                throwOnError: false,
                strict: false,
                output: 'html',
            })
        } catch (_) {
            rendered = escapeHtml(cleanTex)
        }
    } else {
        rendered = escapeHtml(cleanTex)
    }
    const tag = displayMode ? 'div' : 'span'
    const cls = displayMode ? 'pdf-math pdf-math-display' : 'pdf-math pdf-math-inline'
    return `<${tag} class="${cls}" data-latex="${escapeHtml(cleanTex)}"${displayMode ? ' data-display="1"' : ''}>${rendered}</${tag}>`
}

const renderInline = text => {
    const tokens = tokenizeMathText(text)
    let out = ''
    for (const token of tokens) {
        if (token.type === 'text') out += renderInlinePlain(token.value)
        else out += renderMathHtml(token.value, token.type === 'display')
    }
    return out
}

const parseTableRow = line => {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
    return trimmed.split('|').map(cell => cell.trim())
}

const isTableSeparator = line => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)

const detectImplicitHeading = trimmed => {
    if (trimmed.length > 110 || /[.!?]$/.test(trimmed)) return 0
    // Numbered section headings: "1 Introduction", "2.1 Episodes", "2.2.3 Temporal..."
    const numbered = trimmed.match(/^(\d+(?:\.\d+)*)\s+[A-Z]/)
    if (numbered) {
        const depth = numbered[1].split('.').length
        return Math.min(4, depth + 1) // 1 -> h2, 2.1 -> h3, 2.2.1 -> h4
    }
    // Standard academic/book headings
    if (/^(?:abstract|introduction|background|related work|methodology|methods|experiments?|results?|evaluation|discussion|conclusions?|references|bibliography|appendix|acknowledgments?|acknowledgements?|contents|preface|foreword|epilogue)$/i.test(trimmed)) {
        return 2
    }
    if (/^(?:chapter|part|section)\s+[\divxlcdm]+(?:\b|[:.\s])/i.test(trimmed)) {
        return 2
    }
    // Standalone ALL-CAPS title/heading (at least 4 letters, no lowercase)
    const letters = trimmed.replace(/[^A-Za-z]/g, '')
    if (letters.length >= 4 && letters === letters.toUpperCase() && trimmed.length <= 100) {
        return trimmed.length > 30 ? 1 : 2
    }
    return 0
}

const renderHtmlTable = tableHtml =>
    tableHtml.replace(/(<t[dh]\b[^>]*>)([\s\S]*?)(<\/t[dh]>)/gi, (_, open, inner, close) =>
        `${open}${renderInline(inner)}${close}`)

export function renderPdfMarkdown(markdown) {
    if (!markdown || !markdown.trim()) return ''
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
    const html = []
    let i = 0

    while (i < lines.length) {
        const line = lines[i]
        const trimmed = line.trim()

        if (!trimmed) { i++; continue }

        // Fenced code block
        if (trimmed.startsWith('```')) {
            const codeLines = []
            i++
            while (i < lines.length && !lines[i].trim().startsWith('```')) {
                codeLines.push(lines[i])
                i++
            }
            if (i < lines.length) i++
            html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
            continue
        }

        // Standalone display math block ($$ ... $$ or \[ ... \])
        if (trimmed === '$$' || trimmed === '\\[') {
            const closer = trimmed === '$$' ? '$$' : '\\]'
            const mathLines = []
            i++
            while (i < lines.length && lines[i].trim() !== closer) {
                mathLines.push(lines[i])
                i++
            }
            if (i < lines.length) i++
            html.push(renderMathHtml(mathLines.join('\n'), true))
            continue
        }
        const singleDisplay = trimmed.match(/^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])$/)
        if (singleDisplay) {
            html.push(renderMathHtml(singleDisplay[1] ?? singleDisplay[2] ?? '', true))
            i++
            continue
        }

        // HTML table emitted by MiniCPM-OCR Table Recognition
        if (/^<table\b/i.test(trimmed)) {
            const tableLines = [trimmed]
            while (!/<\/table>/i.test(tableLines[tableLines.length - 1]) && i + 1 < lines.length) {
                i++
                tableLines.push(lines[i].trim())
            }
            html.push(renderHtmlTable(tableLines.join('\n')))
            i++
            continue
        }

        // Cropped figure image (![alt](src) or standalone <img ...>)
        const mdImg = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/)
        if (mdImg) {
            html.push(`<figure class="pdf-figure"><img src="${escapeHtml(mdImg[2])}" alt="${escapeHtml(mdImg[1])}"></figure>`)
            i++
            continue
        }
        if (/^<img\b[^>]*>$/i.test(trimmed)) {
            html.push(`<figure class="pdf-figure">${trimmed}</figure>`)
            i++
            continue
        }

        // Markdown headings (# ... ######)
        const heading = trimmed.match(/^(#{1,6})\s+(.+)$/)
        if (heading) {
            const level = heading[1].length
            html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`)
            i++
            continue
        }

        // Markdown table
        if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            const headers = parseTableRow(trimmed)
            i += 2
            const rows = []
            while (i < lines.length && lines[i].trim().includes('|')) {
                rows.push(parseTableRow(lines[i]))
                i++
            }
            const thead = `<thead><tr>${headers.map(h => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`
            const tbody = `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody>`
            html.push(`<table>${thead}${tbody}</table>`)
            continue
        }

        // Blockquote
        if (trimmed.startsWith('>')) {
            const quoteLines = []
            while (i < lines.length && lines[i].trim().startsWith('>')) {
                quoteLines.push(lines[i].trim().replace(/^>\s?/, ''))
                i++
            }
            html.push(`<blockquote><p>${renderInline(quoteLines.join(' '))}</p></blockquote>`)
            continue
        }

        // Unordered list (-, *, •)
        if (/^[-*•]\s+/.test(trimmed)) {
            const items = []
            while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
                items.push(lines[i].trim().replace(/^[-*•]\s+/, ''))
                i++
            }
            html.push(`<ul>${items.map(it => `<li>${renderInline(it)}</li>`).join('')}</ul>`)
            continue
        }

        // Ordered list (1. ...)
        if (/^\d+\.\s+/.test(trimmed)) {
            const items = []
            while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
                items.push(lines[i].trim().replace(/^\d+\.\s+/, ''))
                i++
            }
            html.push(`<ol>${items.map(it => `<li>${renderInline(it)}</li>`).join('')}</ol>`)
            continue
        }

        // Implicit PDF heading (MiniCPM-OCR emits plain headings without #)
        const implicitLevel = detectImplicitHeading(trimmed)
        if (implicitLevel) {
            html.push(`<h${implicitLevel}>${renderInline(trimmed)}</h${implicitLevel}>`)
            i++
            continue
        }

        // Each plain line from MiniCPM-OCR is already a full paragraph
        html.push(`<p>${renderInline(trimmed)}</p>`)
        i++
    }

    return html.join('\n')
}

const PDF_SECTION_CSS = `
.pdf-ocr-skeleton {
    padding: 0.5em 0;
}
.pdf-ocr-status {
    font-size: 0.85em;
    opacity: 0.55;
    margin: 0 0 1.25em 0;
}
.pdf-ocr-skeleton-line {
    height: 0.9em;
    border-radius: 4px;
    margin-bottom: 0.85em;
    background: currentColor;
    opacity: 0.12;
    animation: pdf-ocr-pulse 1.5s ease-in-out infinite;
}
@keyframes pdf-ocr-pulse {
    0%, 100% { opacity: 0.08; }
    50% { opacity: 0.2; }
}
.pdf-math-display {
    display: block;
    margin: 0.9em 0;
    overflow-x: auto;
    text-align: center;
}
.pdf-ocr-body h1,
.pdf-ocr-body h2,
.pdf-ocr-body h3,
.pdf-ocr-body h4 {
    line-height: 1.25;
    margin: 1.2em 0 0.45em 0;
}
.pdf-ocr-body h1 { font-size: 1.45em; }
.pdf-ocr-body h2 { font-size: 1.25em; }
.pdf-ocr-body h3 { font-size: 1.1em; }
.pdf-ocr-body p {
    margin: 0 0 0.85em 0;
}
.pdf-figure {
    margin: 0.9em 0;
    text-align: center;
}
.pdf-figure img {
    max-width: 100%;
    height: auto;
    border-radius: 4px;
}
.pdf-ocr-body table {
    border-collapse: collapse;
    margin: 1em 0;
    width: 100%;
    font-size: 0.92em;
}
.pdf-ocr-body th, .pdf-ocr-body td {
    border: 1px solid currentColor;
    padding: 0.35em 0.55em;
    text-align: left;
}
.pdf-ocr-body pre {
    overflow-x: auto;
    padding: 0.75em;
    border-radius: 6px;
    background: rgba(127, 127, 127, 0.12);
}
.pdf-ocr-error {
    opacity: 0.75;
    padding: 1em 0;
}
`

const makeSkeletonHtml = pageNum => `<div class="pdf-ocr-skeleton" id="pdf-ocr-skeleton">
<p class="pdf-ocr-status">Converting page ${pageNum} to EPUB…</p>
${['92%', '100%', '86%', '96%', '70%', '98%', '89%', '62%']
    .map(w => `<div class="pdf-ocr-skeleton-line" style="width:${w}"></div>`)
    .join('')}
</div>`

export function buildPdfSectionHtml({ pageNum, totalPages, markdown = '', loading = false }) {
    const bodyHtml = loading ? '' : renderPdfMarkdown(markdown)
    const pendingAttr = loading ? ' data-pdf-ocr-pending="1"' : ''
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="foliate:///reader/katex/katex.min.css">
<style>${PDF_SECTION_CSS}</style>
</head>
<body data-pdf-ocr-page="${pageNum}" data-pdf-ocr-total="${totalPages}"${pendingAttr}>
${loading ? makeSkeletonHtml(pageNum) : ''}
<div id="pdf-ocr-body" class="pdf-ocr-body">${bodyHtml}</div>
</body>
</html>`
}
