import { makeBook, NotFoundError, UnsupportedTypeError } from '../leaf-js/view.js'
import { Overlayer } from '../leaf-js/overlayer.js'
import { FootnoteHandler } from '../leaf-js/footnotes.js'
import { toPangoMarkup } from './markup.js'
import { AIOverlay } from './ai-overlay.js'
import { extractCurrentPageData, extractPageAtOffset, getPageIdentity, getAheadPageIds } from './ai-page-extractor.js'
import { KokoroTTS } from './kokoro-tts.js'
import { renderPdfMarkdown } from './pdf-markdown.js'

globalThis.reader ??= {
    showAILoading: () => {},
    showAISimplified: () => {},
    showAIError: () => {},
    hideAIOverlay: () => {},
    syncAILayout: () => {},
    getCurrentPageTextData: () => null,
    getAheadPageIds: () => [],
    getPageTextDataAtOffset: () => null,
    kokoroTTSConfig: () => {},
    kokoroTTSStart: () => {},
    kokoroTTSResume: () => {},
    kokoroTTSPause: () => {},
    kokoroTTSStop: () => {},
    kokoroTTSPrev: () => {},
    kokoroTTSNext: () => {},
    kokoroTTSSpeakText: () => {},
}

const format = {}

const emit = x => globalThis.webkit.messageHandlers.viewer
    .postMessage(JSON.stringify(x))

// Bridge for lazy PDF OCR streaming + disk cache via GJS PdfOcrProxy
const pdfOcrCachePending = new Map()
let pdfOcrReqCounter = 0
let pdfOcrActive = null

const flushPdfRender = (state, final = false) => {
    if (!state?.doc?.defaultView) return
    const bodyEl = state.doc.getElementById('pdf-ocr-body')
    if (!bodyEl) return
    const skel = state.doc.getElementById('pdf-ocr-skeleton')
    if (skel) skel.hidden = true
    bodyEl.innerHTML = renderPdfMarkdown(state.buffer)
    if (final) {
        delete state.doc.body.dataset.pdfOcrPending
        state.book?._setPdfSectionMarkdown?.(state.pageNum, state.buffer)
    }
    try { state.view?.renderer?.expand?.() } catch (_) {}
}

globalThis.pdfOcr = {
    getCached(pageNum) {
        return new Promise(resolve => {
            const requestId = ++pdfOcrReqCounter
            pdfOcrCachePending.set(requestId, resolve)
            emit({ type: 'pdf-ocr', action: 'get-cache', requestId, pageNum })
        })
    },
    onCached(requestId, markdown) {
        const resolve = pdfOcrCachePending.get(requestId)
        if (resolve) {
            pdfOcrCachePending.delete(requestId)
            resolve(markdown ?? null)
        }
    },
    startPage(pageNum, totalPages, doc, view, book) {
        if (pdfOcrActive?.renderTimer) clearTimeout(pdfOcrActive.renderTimer)
        pdfOcrActive = { pageNum, doc, view, book, buffer: '', renderTimer: null }
        emit({ type: 'pdf-ocr', action: 'start', pageNum, totalPages })
    },
    prefetch(pageNum, totalPages) {
        emit({ type: 'pdf-ocr', action: 'prefetch', pageNum, totalPages })
    },
    onChunk(pageNum, delta) {
        if (!pdfOcrActive || pdfOcrActive.pageNum !== pageNum) return
        pdfOcrActive.buffer += delta
        if (!pdfOcrActive.renderTimer) {
            pdfOcrActive.renderTimer = setTimeout(() => {
                if (!pdfOcrActive || pdfOcrActive.pageNum !== pageNum) return
                pdfOcrActive.renderTimer = null
                flushPdfRender(pdfOcrActive, false)
            }, 120)
        }
    },
    onDone(pageNum, fullMarkdown) {
        if (!pdfOcrActive || pdfOcrActive.pageNum !== pageNum) return
        if (pdfOcrActive.renderTimer) {
            clearTimeout(pdfOcrActive.renderTimer)
            pdfOcrActive.renderTimer = null
        }
        pdfOcrActive.buffer = fullMarkdown ?? pdfOcrActive.buffer
        flushPdfRender(pdfOcrActive, true)
        pdfOcrActive = null
    },
    onError(pageNum, message) {
        if (!pdfOcrActive || pdfOcrActive.pageNum !== pageNum) return
        if (pdfOcrActive.renderTimer) {
            clearTimeout(pdfOcrActive.renderTimer)
            pdfOcrActive.renderTimer = null
        }
        const doc = pdfOcrActive.doc
        if (doc?.defaultView) {
            const skel = doc.getElementById('pdf-ocr-skeleton')
            if (skel) skel.hidden = true
            const bodyEl = doc.getElementById('pdf-ocr-body')
            if (bodyEl) {
                const p = doc.createElement('p')
                p.className = 'pdf-ocr-error'
                p.textContent = message || 'PDF OCR failed.'
                bodyEl.replaceChildren(p)
            }
        }
        pdfOcrActive = null
    },
}

const formatLanguageMap = x => {
    if (!x) return ''
    if (typeof x === 'string') return x
    const keys = Object.keys(x)
    return x[keys[0]]
}

const getSelectionRange = sel => {
    if (!sel.rangeCount) return
    const range = sel.getRangeAt(0)
    if (range.collapsed) return
    return range
}

const getLang = el => {
    const lang = el.lang || el?.getAttributeNS?.('http://www.w3.org/XML/1998/namespace', 'lang')
    if (lang) return lang
    if (el.parentElement) return getLang(el.parentElement)
}

const getParagraphContext = range => {
    const startEl = range.startContainer.nodeType === 1
        ? range.startContainer
        : range.startContainer.parentElement
    const block = startEl?.closest?.('p, li, blockquote, dd, div, section') || startEl
    if (!block) return { prevParagraph: '', currentParagraph: '', nextParagraph: '' }
    const getText = el => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 800)
    const findSibling = (el, dir) => {
        let cur = el?.[dir]
        while (cur) {
            const t = getText(cur)
            if (t) return t
            cur = cur[dir]
        }
        return ''
    }
    return {
        prevParagraph: findSibling(block, 'previousElementSibling'),
        currentParagraph: getText(block),
        nextParagraph: findSibling(block, 'nextElementSibling'),
    }
}

const escapeXml = str => str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')

const blobToBase64 = blob => new Promise(resolve => {
    const reader = new FileReader()
    reader.readAsDataURL(blob)
    reader.onloadend = () => resolve(reader.result.split(',')[1])
})

const embedImages = async doc => {
    for (const el of doc.querySelectorAll('img[src]')) {
        const res = await fetch(el.src)
        const blob = await res.blob()
        el.src = `data:${blob.type};base64,${await blobToBase64(blob)}`
    }
}

const getHTML = async range => {
    const fragment = range.cloneContents()
    await embedImages(fragment)
    return new XMLSerializer().serializeToString(fragment)
}

const getCSS = ({
    lineHeight, justify, hyphenate, invert, theme, overrideFont,
    fontFamily, fontGeneric, userStylesheet, mediaActiveClass,
}) => [`
    @namespace epub "http://www.idpf.org/2007/ops";
    @media print {
        html {
            column-width: auto !important;
            height: auto !important;
            width: auto !important;
        }
    }
    @media screen {
        html {
            color-scheme: ${invert ? 'only light' : 'light dark'};
            color: ${theme.light.fg};
        }
        a:any-link {
            color: ${theme.light.link};
            text-decoration-color: light-dark(
                color-mix(in srgb, currentColor 20%, transparent),
                color-mix(in srgb, currentColor 40%, transparent));
            text-underline-offset: .1em;
            &:hover {
                text-decoration-color: unset;
            }
        }
        @media (prefers-color-scheme: dark) {
            html {
                color: ${invert ? theme.inverted.fg : theme.dark.fg};
                ${invert ? '-webkit-font-smoothing: antialiased;' : ''}
            }
            a:any-link {
                color: ${invert ? theme.inverted.link : theme.dark.link};
            }
        }
        aside[epub|type~="footnote"] {
            display: none;
        }
    }
    html {
        line-height: ${lineHeight};
        hanging-punctuation: allow-end last;
        orphans: 2;
        widows: 2;
    }
    [align="left"] { text-align: left; }
    [align="right"] { text-align: right; }
    [align="center"] { text-align: center; }
    [align="justify"] { text-align: justify; }
    :is(hgroup, header) p {
        text-align: unset;
        hyphens: unset;
    }
    h1, h2, h3, h4, h5, h6, hgroup, th {
        text-wrap: balance;
    }
    pre {
        white-space: pre-wrap !important;
        tab-size: 2;
    }
`, `
    @media screen and (prefers-color-scheme: light) {
        ${theme.light.bg !== '#ffffff' ? `
        html, body {
            color: ${theme.light.fg} !important;
            background: none !important;
        }
        body * {
            color: inherit !important;
            border-color: currentColor !important;
            background-color: ${theme.light.bg} !important;
        }
        a:any-link {
            color: ${theme.light.link} !important;
        }
        svg, img {
            background-color: transparent !important;
            mix-blend-mode: multiply;
        }
        .${CSS.escape(mediaActiveClass)}, .${CSS.escape(mediaActiveClass)} * {
            color: ${theme.light.fg} !important;
            background: color-mix(in hsl, ${theme.light.fg}, #fff 50%) !important;
            background: color-mix(in hsl, ${theme.light.fg}, ${theme.light.bg} 85%) !important;
        }` : ''}
    }
    @media screen and (prefers-color-scheme: dark) {
        ${invert ? '' : `
        html, body {
            color: ${theme.dark.fg} !important;
            background: none !important;
        }
        body * {
            color: inherit !important;
            border-color: currentColor !important;
            background-color: ${theme.dark.bg} !important;
        }
        a:any-link {
            color: ${theme.dark.link} !important;
        }
        .${CSS.escape(mediaActiveClass)}, .${CSS.escape(mediaActiveClass)} * {
            color: ${theme.dark.fg} !important;
            background: color-mix(in hsl, ${theme.dark.fg}, #000 50%) !important;
            background: color-mix(in hsl, ${theme.dark.fg}, ${theme.dark.bg} 75%) !important;
        }`}
    }
    p, li, blockquote, dd {
        line-height: ${lineHeight};
        text-align: ${justify ? 'justify' : 'start'};
        hyphens: ${hyphenate ? 'auto' : 'none'};
    }
    ${overrideFont ? (fontFamily
        ? `html, body, * { font-family: "${fontFamily.replaceAll('"', '\\"')}", ${fontGeneric || 'serif'} !important }
           code, pre, kbd, samp, tt, code *, pre *, kbd *, samp *, tt * { font-family: revert !important }`
        : '* { font-family: revert !important }') : ''}
` + userStylesheet]

const frameRect = (frame, rect, sx = 1, sy = 1) => {
    const left = sx * rect.left + frame.left
    const right = sx * rect.right + frame.left
    const top = sy * rect.top + frame.top
    const bottom = sy * rect.bottom + frame.top
    return { left, right, top, bottom }
}

const pointIsInView = ({ x, y }) =>
    x > 0 && y > 0 && x < window.innerWidth && y < window.innerHeight

const getPosition = target => {
    // TODO: vertical text
    const frameElement = (target.getRootNode?.() ?? target?.endContainer?.getRootNode?.())
        ?.defaultView?.frameElement

    const transform = frameElement ? getComputedStyle(frameElement).transform : ''
    const match = transform.match(/matrix\((.+)\)/)
    const [sx, , , sy] = match?.[1]?.split(/\s*,\s*/)?.map(x => parseFloat(x)) ?? []

    const frame = frameElement?.getBoundingClientRect() ?? { top: 0, left: 0 }
    const rects = Array.from(target.getClientRects())
    const first = frameRect(frame, rects[0], sx, sy)
    const last = frameRect(frame, rects.at(-1), sx, sy)
    const start = {
        point: { x: (first.left + first.right) / 2, y: first.top },
        dir: 'up',
    }
    const end = {
        point: { x: (last.left + last.right) / 2, y: last.bottom },
        dir: 'down',
    }
    const startInView = pointIsInView(start.point)
    const endInView = pointIsInView(end.point)
    if (!startInView && !endInView) return { point: { x: 0, y: 0 } }
    if (!startInView) return end
    if (!endInView) return start
    return start.point.y > window.innerHeight - end.point.y ? start : end
}

const footnoteDialog = document.getElementById('footnote-dialog')
footnoteDialog.addEventListener('close', () => {
    emit({ type: 'dialog-close' })
    const view = footnoteDialog.querySelector('foliate-view')
    view.close()
    view.remove()
    if (footnoteDialog.returnValue === 'go')
        globalThis.reader.view.goTo(footnoteDialog.querySelector('[name="href"]').value)
    footnoteDialog.returnValue = null
})
footnoteDialog.addEventListener('click', e =>
    e.target === footnoteDialog ? footnoteDialog.close() : null)

class Reader {
    #footnoteHandler = new FootnoteHandler()
    #aiOverlay = new AIOverlay({
        onShowImage: ({ base64, mimetype }) =>
            emit({ type: 'show-image', base64, mimetype }),
        onSelect: ({ range, text }) => this.#showAISelection({ range, text }),
        onRemoveHighlight: ({ pageKey, id }) =>
            emit({ type: 'ai-highlight-remove', pageKey, id }),
    })
    #lastHeadLabel = ''
    #isAIShowing = false
    #ttsEngine = 'default'
    kokoroTTS = null
    style = {
        spacing: 1.4,
        justify: true,
        hyphenate: true,
        invert: false,
    }
    constructor(book) {
        this.book = book
        if (book.metadata?.description)
            book.metadata.description = toPangoMarkup(book.metadata.description)
        this.pageTotal = book.pageList
            ?.findLast(x => !isNaN(parseInt(x.label)))?.label
        this.style.mediaActiveClass = book.media?.activeClass

        this.book.transformTarget?.addEventListener('data', ({ detail }) => {
            detail.data = Promise.resolve(detail.data).catch(e => {
                console.error(new Error(`Failed to load ${detail.name}`, { cause: e }))
                return ''
            })
        })

        this.#footnoteHandler.addEventListener('before-render', e => {
            const { view } = e.detail
            view.addEventListener('link', e => {
                e.preventDefault()
                const { href } = e.detail
                this.view.goTo(href)
                footnoteDialog.close()
            })
            view.addEventListener('external-link', e => {
                e.preventDefault()
                emit({ type: 'external-link', ...e.detail })
            })
            footnoteDialog.querySelector('main').replaceChildren(view)

            const { renderer } = view
            renderer.setAttribute('flow', 'scrolled')
            renderer.setAttribute('margin', '12px')
            renderer.setAttribute('gap', '5%')
            renderer.setStyles(getCSS(this.style))
        })
        this.#footnoteHandler.addEventListener('render', e => {
            const { href, hidden, type } = e.detail

            footnoteDialog.querySelector('[name="href"]').value = href
            footnoteDialog.querySelector('[value="go"]').style.display =
                hidden ? 'none' : 'block'

            const { uiText } = globalThis
            footnoteDialog.querySelector('header').innerText =
                uiText.references[type] ?? uiText.references.footnote
            footnoteDialog.querySelector('[value="go"]').innerText =
                uiText.references[type + '-go'] ?? uiText.references['footnote-go']

            footnoteDialog.showModal()
            emit({ type: 'dialog-open' })
        })
    }
    async init() {
        this.view = document.createElement('foliate-view')
        this.kokoroTTS = new KokoroTTS({
            view: this.view,
            aiOverlay: this.#aiOverlay,
            onStateChange: state => emit({ type: 'kokoro-tts', event: 'state', state }),
            onError: message => emit({ type: 'kokoro-tts', event: 'error', message }),
            onProxyRequest: req => emit({ type: 'kokoro-tts', event: 'proxy', ...req }),
        })
        this.#handleEvents()
        await this.view.open(this.book)
        document.body.append(this.view)
        this.sectionFractions = this.view.getSectionFractions()
    }
    setAppearance({ style, layout, autohideCursor }) {
        Object.assign(this.style, style)
        const { theme } = style
        const $style = document.documentElement.style
        $style.setProperty('--light-bg', theme.light.bg)
        $style.setProperty('--light-fg', theme.light.fg)
        $style.setProperty('--dark-bg', theme.dark.bg)
        $style.setProperty('--dark-fg', theme.dark.fg)
        const renderer = this.view?.renderer
        if (renderer) {
            renderer.setAttribute('flow', layout.flow)
            renderer.setAttribute('gap', layout.gap * 100 + '%')
            renderer.setAttribute('max-inline-size', layout.maxInlineSize + 'px')
            renderer.setAttribute('max-block-size', layout.maxBlockSize + 'px')
            renderer.setAttribute('max-column-count', layout.maxColumnCount)
            if (layout.animated) renderer.setAttribute('animated', '')
            else renderer.removeAttribute('animated')
            renderer.setStyles?.(getCSS(this.style))
        }
        document.body.classList.toggle('invert', this.style.invert)
        if (autohideCursor) this.view?.setAttribute('autohide-cursor', '')
        else this.view?.removeAttribute('autohide-cursor')
        this.#aiOverlay.syncLayout(this.view, this.style)
    }
    #handleEvents() {
        this.view.addEventListener('relocate', e => {
            const { heads, feet } = this.view.renderer
            if (heads) {
                const { tocItem } = e.detail
                this.#lastHeadLabel = tocItem?.label ?? ''
                this.#updateRunningHead()
                if (heads.length > 1)
                    heads[0].innerText = formatLanguageMap(this.book.metadata.title)
            }
            if (feet) {
                const { pageItem, location: { current, next, total } } = e.detail
                if (pageItem) {
                    // only show page number at the end
                    // because we only have visible range for the spread,
                    // not each column
                    feet.at(-1).innerText = format.page(pageItem.label, this.pageTotal)
                    if (feet.length > 1)
                        feet[0].innerText = format.loc(current + 1, total)
                }
                else {
                    feet[0].innerText = format.loc(current + 1, total)
                    if (feet.length > 1) {
                        const r = 1 - 1 / feet.length
                        const end = Math.floor((1 - r) * current + r * next)
                        feet.at(-1).innerText = format.loc(end + 1, total)
                    }
                }
            }
            const pageInfo = getPageIdentity(this.view, 0)
            emit({ type: 'relocate', ...e.detail, pageInfo })
        })
        this.view.addEventListener('create-overlay', e =>
            emit({ type: 'create-overlay', ...e.detail }))
        this.view.addEventListener('show-annotation', e => {
            const { value, index, range } = e.detail
            const pos = getPosition(range)
            this.#showAnnotation({ index, range, value, pos })
        })
        this.view.addEventListener('draw-annotation', e => {
            const { draw, annotation, doc, range } = e.detail
            const { color } = annotation
            if (['underline', 'squiggly', 'strikethrough'].includes(color)) {
                const { defaultView } = doc
                const node = range.startContainer
                const el = node.nodeType === 1 ? node : node.parentElement
                const { writingMode } = defaultView.getComputedStyle(el)
                draw(Overlayer[color], { writingMode })
            }
            else draw(Overlayer.highlight, { color })
        })
        this.view.addEventListener('external-link', e => {
            e.preventDefault()
            emit({ type: 'external-link', ...e.detail })
        })
        this.view.addEventListener('link', e =>
            this.#footnoteHandler.handle(this.book, e)?.catch(err => {
                console.warn(err)
                this.view.goTo(e.detail.href)
            }))
        this.view.addEventListener('load', e => this.#onLoad(e))
        this.view.history.addEventListener('index-change', e => {
            const { canGoBack, canGoForward } = e.target
            emit({ type: 'history-index-change', canGoBack, canGoForward })
        })
    }
    #onLoad(e) {
        emit({ type: 'section-loaded' })
        const { doc, index } = e.detail
        if (this.book?._isPdfOcr) {
            const pageNum = index + 1
            const totalPages = this.book._pdfTotalPages || this.book.sections?.length || 0
            if (doc.body?.dataset?.pdfOcrPending === '1') {
                globalThis.pdfOcr.startPage(pageNum, totalPages, doc, this.view, this.book)
            } else if (pageNum < totalPages) {
                globalThis.pdfOcr.prefetch(pageNum, totalPages)
            }
        }
        for (const img of doc.querySelectorAll('img'))
            img.addEventListener('dblclick', () => fetch(img.src)
                .then(res => res.blob())
                .then(blob => Promise.all([blobToBase64(blob), blob.type]))
                .then(([base64, mimetype]) =>
                    emit({ type: 'show-image', base64, mimetype }))
                .catch(e => console.error(e)))

        doc.addEventListener('pointerup', () => {
            const sel = doc.getSelection()
            const range = getSelectionRange(sel)
            if (!range) return
            // prevent click event
            doc.addEventListener('click', e => e.stopPropagation(), { capture: true, once: true })
            const pos = getPosition(range)
            const value = this.view.getCFI(index, range)
            const lang = getLang(range.commonAncestorContainer)
            const text = sel.toString()
            this.#showSelection({ index, range, lang, value, pos, text })
        })
    }
    #showAnnotation({ index, range, value, pos }) {
        globalThis.showSelection({ type: 'annotation', value, pos })
            .then(action => {
                if (action === 'select')
                    this.#showSelection({ index, range, value, pos })
            })
    }
    #showSelection({ index, range, lang, value, pos, text }) {
        if (!text) {
            const sel = range.startContainer.ownerDocument.getSelection()
            sel.removeAllRanges()
            sel.addRange(range)
            text = sel.toString()
        }
        const content = range.toString()
        const context = getParagraphContext(range)
        globalThis.showSelection({ type: 'selection', text, content, lang, value, pos, context }).then(action => {
            switch (action) {
                case 'copy': getHTML(range).then(html =>
                    emit({ type: 'selection', action, text, html }))
                    break
                case 'copy-citation':
                    emit({ type: 'selection', action, text, value,
                        ...this.view.getProgressOf(index, range) })
                    break
                case 'highlight':
                    this.#showAnnotation({ index, range, value, pos })
                    break
                case 'print':
                    this.printRange(range.startContainer.ownerDocument, range)
                    break
                case 'speak-from-here':
                    if (this.#ttsEngine === 'kokoro') {
                        this.kokoroTTS?.startFromRange(range)
                    } else {
                        this.view.initTTS().then(() => emit({
                            type: 'selection', action,
                            ssml: this.view.tts.from(range),
                        }))
                    }
                    break
            }
        })
    }
    #showAISelection({ range, text }) {
        const rects = Array.from(range.getClientRects())
        if (!rects.length) return
        const first = rects[0]
        const last = rects.at(-1)
        const pos = first.top > window.innerHeight - last.bottom
            ? { point: { x: (first.left + first.right) / 2, y: first.top }, dir: 'up' }
            : { point: { x: (last.left + last.right) / 2, y: last.bottom }, dir: 'down' }
        const content = range.toString()
        const lang = this.view?.language?.canonical ?? 'en'
        const value = this.view?.lastLocation?.cfi ?? ''
        const context = getParagraphContext(range)
        globalThis.showSelection({
            type: 'selection', text, content, lang, value, pos, context, isAI: true,
        }).then(action => {
            if (!action) return
            if (typeof action === 'object' && action.action === 'ai-highlight') {
                const added = this.#aiOverlay.addHighlight(range, action.color)
                if (added) emit({ type: 'ai-highlight-add', ...added })
                return
            }
            switch (action) {
                case 'copy':
                    emit({ type: 'selection', action, text, html: escapeXml(text) })
                    break
                case 'copy-citation':
                    emit({ type: 'selection', action, text, value })
                    break
                case 'speak-from-here': {
                    if (this.#ttsEngine === 'kokoro') {
                        this.kokoroTTS?.startFromRange(range)
                    } else {
                        const spoken = this.#aiOverlay.getTextFromRange(range)
                        if (spoken) emit({
                            type: 'selection', action,
                            ssml: `<speak>${escapeXml(spoken)}</speak>`,
                        })
                    }
                    break
                }
            }
        })
    }
    printRange(doc, range) {
        const iframe = document.createElement('iframe')
        // NOTE: it needs `allow-scripts` to remove the frame after printing
        // and `allow-modals` to show the print dialog
        iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-modals')
        const css = getCSS(this.style)
        iframe.addEventListener('load', () => {
            const doc = iframe.contentDocument

            const beforeStyle = doc.createElement('style')
            beforeStyle.textContent = css[0]
            doc.head.prepend(beforeStyle)

            const afterStyle = doc.createElement('style')
            afterStyle.textContent = css[1]
            doc.head.append(afterStyle)

            if (range) {
                const frag = range.cloneContents()
                doc.body.replaceChildren()
                doc.body.appendChild(frag)
            }
            iframe.contentWindow.addEventListener('afterprint', () =>
                iframe.remove())
            iframe.contentWindow.print()
        }, { once: true })

        iframe.src = doc.defaultView.frameElement.src
        iframe.style.display = 'none'
        document.body.append(iframe)
    }
    print() {
        this.printRange(this.view.renderer.getContents()[0]?.doc)
    }
    async getCover() {
        try {
            const blob = await this.book.getCover?.()
            return blob ? blobToBase64(blob) : null
        } catch (e) {
            console.warn(e)
            console.warn('Failed to load cover')
            return null
        }
    }

    // wrap these renderer methods
    // because `FoliateWebView.exec()` can only pass one argument
    scrollBy([x, y]) {
        return this.view.renderer.scrollBy?.(x, y)
    }
    snap([x, y]) {
        return this.view.renderer.snap?.(x, y)
    }
    #updateRunningHead() {
        const heads = this.view?.renderer?.heads
        if (!heads?.length) return
        const label = this.#lastHeadLabel
        heads.at(-1).innerText = this.#isAIShowing
            ? (label ? `✦ ${label}` : '✦')
            : label
    }
    prev(distance) {
        if (this.#aiOverlay.prevSubPage()) return
        return this.view.prev(distance)
    }
    next(distance) {
        if (this.#aiOverlay.nextSubPage()) return
        return this.view.next(distance)
    }
    goLeft() {
        const rtl = this.book?.dir === 'rtl'
        if (rtl ? this.#aiOverlay.nextSubPage() : this.#aiOverlay.prevSubPage()) return
        return this.view.goLeft()
    }
    goRight() {
        const rtl = this.book?.dir === 'rtl'
        if (rtl ? this.#aiOverlay.prevSubPage() : this.#aiOverlay.nextSubPage()) return
        return this.view.goRight()
    }
    showAILoading() {
        this.#isAIShowing = false
        this.#updateRunningHead()
        this.#aiOverlay.syncLayout(this.view, this.style)
        this.#aiOverlay.showLoading()
        this.kokoroTTS?.onAIPageLoading()
    }
    showAISimplified({ text, images, pageKey, highlights } = {}) {
        this.#isAIShowing = true
        this.#updateRunningHead()
        this.#aiOverlay.syncLayout(this.view, this.style)
        this.#aiOverlay.showSimplified(text, images, pageKey, highlights)
        this.kokoroTTS?.onAIPageReady(pageKey)
    }
    showAIError({ message } = {}) {
        this.#isAIShowing = false
        this.#updateRunningHead()
        this.#aiOverlay.syncLayout(this.view, this.style)
        this.#aiOverlay.showError(message)
    }
    hideAIOverlay() {
        this.#isAIShowing = false
        this.#updateRunningHead()
        this.#aiOverlay.hide()
        this.kokoroTTS?.onAIOverlayHidden()
    }
    syncAILayout() {
        this.#aiOverlay.syncLayout(this.view, this.style)
    }
    getCurrentPageTextData() {
        return extractCurrentPageData(this.view)
    }
    getAheadPageIds({ count = 0 } = {}) {
        return getAheadPageIds(this.view, count)
    }
    getPageTextDataAtOffset({ offset = 1 } = {}) {
        return extractPageAtOffset(this.view, offset)
    }
    kokoroTTSConfig({ engine, voice, speed } = {}) {
        if (engine) this.#ttsEngine = engine
        this.kokoroTTS?.setConfig({ voice, speed })
    }
    kokoroTTSStart() {
        return this.kokoroTTS?.start()
    }
    kokoroTTSResume() {
        return this.kokoroTTS?.resume()
    }
    kokoroTTSPause() {
        return this.kokoroTTS?.pause()
    }
    kokoroTTSStop() {
        this.kokoroTTS?.stop()
    }
    kokoroTTSPrev() {
        return this.kokoroTTS?.prev()
    }
    kokoroTTSNext() {
        return this.kokoroTTS?.next()
    }
    kokoroTTSSpeakText(text) {
        return this.kokoroTTS?.speakPlainText(text)
    }
}

globalThis.visualViewport.addEventListener('resize', () =>
    emit({ type: 'pinch-zoom', scale: globalThis.visualViewport.scale }))

const printf = (str, args) => {
    for (const arg of args) str = str.replace('%s', arg)
    return str
}

const open = async (file, Reader) => {
    try {
        const book = await makeBook(file)
        const reader = new Reader(book)
        globalThis.reader = reader
        await reader.init()
        emit({ type: 'book-ready', book, reader })
    }
    catch (e) {
        if (e instanceof NotFoundError)
            emit({ type: 'book-error', id: 'not-found' })
        else if (e instanceof UnsupportedTypeError)
            emit({ type: 'book-error', id: 'unsupported-type' })
        else throw e
    }
}

globalThis.loadFile = () => document.getElementById('file-input').click()

globalThis.init = ({ uiText }) => {
    globalThis.uiText = uiText

    format.loc = (a, b) => printf(uiText.loc, [a, b])
    format.page = (a, b) => b
        ? printf(uiText.page, [a, b])
        : printf(uiText.pageWithoutTotal, [a])

    footnoteDialog.querySelector('[value="close"]').innerText = uiText.close

    document.getElementById('file-input').onchange = e => open(e.target.files[0], Reader)
        .catch(({ message, stack }) => emit({ type: 'book-error', message, stack }))
    globalThis.loadFile()
}

globalThis.initImport = () => {
    const view = document.createElement('foliate-view')
    class Reader {
        constructor(book) {
            this.book = book
            if (book.metadata?.description)
                book.metadata.description = toPangoMarkup(book.metadata.description)
        }
        async init() {
            await view.open(this.book)
        }
        async getCover() {
            try {
                const blob = await this.book.getCover?.()
                return blob ? blobToBase64(blob) : null
            } catch (e) {
                console.warn(e)
                console.warn('Failed to load cover')
                return null
            }
        }
    }
    document.getElementById('file-input').onchange = e => open(e.target.files[0], Reader)
        .catch(({ message, stack }) => emit({ type: 'book-error', message, stack }))
}

emit({ type: 'ready' })
