/**
 * Seamless, chrome-free page renderer inside the reader webview for AI-simplified book pages.
 * Aligns directly to Foliate's paginator content box and renders paragraphs, native MathML LaTeX, and tagged images.
 */

import { appendFormattedText } from './ai-latex-renderer.js'

const IMAGE_TAG_RE = /(\[\[\s*IMAGE_\d+\s*\]\])/g
const DISPLAY_MATH_BLOCK_RE = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])$/

const HIGHLIGHT_STYLES = {
    yellow: { background: 'rgba(255, 224, 102, 0.45)' },
    orange: { background: 'rgba(255, 169, 77, 0.45)' },
    red: { background: 'rgba(255, 135, 135, 0.45)' },
    magenta: { background: 'rgba(229, 153, 247, 0.45)' },
    violet: { background: 'rgba(177, 151, 252, 0.45)' },
    blue: { background: 'rgba(116, 192, 252, 0.45)' },
    cyan: { background: 'rgba(102, 217, 232, 0.45)' },
    green: { background: 'rgba(140, 233, 154, 0.45)' },
    underline: { background: 'transparent', textDecoration: 'underline 2px currentColor' },
    squiggly: { background: 'transparent', textDecoration: 'underline wavy currentColor' },
    strikethrough: { background: 'transparent', textDecoration: 'line-through' },
}

export class AIOverlay {
    #element
    #content
    #textContainer
    #skeletonContainer
    #errorContainer
    #errorMsg
    #currentText = ''
    #currentImages = []
    #currentPageKey = ''
    #currentHighlights = []
    #baseFontSize = 16
    #onShowImage = null
    #onSelect = null
    #onRemoveHighlight = null
    #subPage = 0
    #subPageCount = 1

    constructor({ onShowImage, onSelect, onRemoveHighlight } = {}) {
        this.#onShowImage = onShowImage ?? null
        this.#onSelect = onSelect ?? null
        this.#onRemoveHighlight = onRemoveHighlight ?? null
        this.#createElements()
        window.addEventListener('resize', () => this.reFit())
    }

    #createElements() {
        this.#element = document.createElement('div')
        this.#element.id = 'ai-page-layer'
        this.#element.className = 'ai-page-layer'
        this.#element.hidden = true

        this.#content = document.createElement('div')
        this.#content.className = 'ai-page-content'

        this.#textContainer = document.createElement('div')
        this.#textContainer.className = 'ai-text-container'
        this.#textContainer.addEventListener('pointerup', () => this.#handlePointerUp())
        this.#textContainer.addEventListener('click', e => {
            const mark = e.target?.closest?.('mark.ai-highlight')
            if (!mark) return
            const sel = document.getSelection()
            if (sel && !sel.isCollapsed) return
            const id = mark.dataset.hlId
            if (!id) return
            this.removeHighlight(id)
            this.#onRemoveHighlight?.({ pageKey: this.#currentPageKey, id })
        })

        this.#skeletonContainer = document.createElement('div')
        this.#skeletonContainer.className = 'ai-skeleton-container'
        this.#skeletonContainer.hidden = true
        for (const w of ['94%', '100%', '88%', '96%', '72%', '98%', '91%', '64%']) {
            const line = document.createElement('div')
            line.className = 'ai-skeleton-line'
            line.style.width = w
            this.#skeletonContainer.append(line)
        }

        this.#errorContainer = document.createElement('div')
        this.#errorContainer.className = 'ai-error-container'
        this.#errorContainer.hidden = true
        this.#errorMsg = document.createElement('div')
        this.#errorMsg.className = 'ai-error-message'
        this.#errorContainer.append(this.#errorMsg)

        this.#content.append(this.#textContainer, this.#skeletonContainer, this.#errorContainer)
        this.#element.append(this.#content)
        document.body.append(this.#element)
    }

    syncLayout(view, style = {}) {
        const renderer = view?.renderer
        const heads = renderer?.heads
        const feet = renderer?.feet

        let top = 48
        let bottom = 48
        let colLeft = null
        let colWidth = null

        const headRect = heads?.[0]?.getBoundingClientRect?.()
        const footRect = feet?.[0]?.getBoundingClientRect?.()
        if (headRect && headRect.height > 0) {
            top = Math.ceil(headRect.bottom)
            if (headRect.width > 120) {
                colLeft = headRect.left
                colWidth = headRect.width
            }
        }
        if (footRect && footRect.height > 0) {
            bottom = Math.max(0, Math.ceil(window.innerHeight - footRect.top))
            if (colWidth === null && footRect.width > 120) {
                colLeft = footRect.left
                colWidth = footRect.width
            }
        }

        this.#element.style.top = `${top}px`
        this.#element.style.bottom = `${bottom}px`

        if (colWidth !== null && colLeft !== null) {
            this.#content.style.marginLeft = `${Math.round(colLeft)}px`
            this.#content.style.marginRight = '0'
            this.#content.style.width = `${Math.round(colWidth)}px`
            this.#content.style.maxWidth = 'none'
        } else {
            this.#content.style.marginLeft = 'auto'
            this.#content.style.marginRight = 'auto'
            this.#content.style.width = '100%'
            this.#content.style.maxWidth = '720px'
        }

        const doc = renderer?.getContents?.()?.[0]?.doc
        let fontSize = style.fontSize || this.#baseFontSize
        if (doc?.body && doc.defaultView) {
            try {
                const sample = doc.querySelector('p') || doc.body
                const parsedSize = parseFloat(doc.defaultView.getComputedStyle(sample).fontSize)
                if (parsedSize && !isNaN(parsedSize)) fontSize = parsedSize
            } catch (_) {}
        }
        this.#baseFontSize = fontSize
        this.#textContainer.style.fontSize = `${this.#baseFontSize}px`

        if (style.fontFamily) {
            const generic = style.fontGeneric || 'serif'
            this.#textContainer.style.fontFamily = `"${style.fontFamily}", ${generic}`
        } else {
            this.#textContainer.style.fontFamily = ''
        }

        if (style.lineHeight) {
            this.#textContainer.style.setProperty('--ai-line-height', String(style.lineHeight))
        }
        this.#textContainer.style.setProperty('--ai-text-align', style.justify ? 'justify' : 'start')
        this.#textContainer.style.setProperty('--ai-hyphens', style.hyphenate ? 'auto' : 'none')

        this.reFit()
    }

    showLoading() {
        this.#element.hidden = false
        this.#textContainer.hidden = true
        this.#errorContainer.hidden = true
        this.#skeletonContainer.hidden = false
    }

    showSimplified(text, images = [], pageKey = '', highlights = []) {
        this.#element.hidden = false
        this.#currentText = text || ''
        this.#currentImages = Array.isArray(images) ? images : []
        this.#currentPageKey = pageKey || ''
        this.#currentHighlights = Array.isArray(highlights) ? [...highlights] : []
        this.#skeletonContainer.hidden = true
        this.#errorContainer.hidden = true
        this.#textContainer.hidden = false

        this.#subPage = 0
        this.#renderContent(this.#currentText, this.#currentImages)
        this.#applyHighlights()
        this.#content.scrollLeft = 0
        this.reFit()
    }

    #handlePointerUp() {
        if (!this.#onSelect) return
        const sel = document.getSelection()
        if (!sel || !sel.rangeCount) return
        const range = sel.getRangeAt(0)
        if (range.collapsed || !this.#textContainer.contains(range.commonAncestorContainer)) return
        const text = sel.toString().trim()
        if (!text) return
        this.#onSelect({ range: range.cloneRange(), text, pageKey: this.#currentPageKey })
    }

    #getRangeOffsets(range) {
        let pos = 0
        let start = -1
        let end = -1
        const walker = document.createTreeWalker(this.#textContainer, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const len = node.nodeValue.length
            if (node === range.startContainer) start = pos + range.startOffset
            if (node === range.endContainer) end = pos + range.endOffset
            pos += len
        }
        if (start < 0 || end <= start) return null
        return { start, end }
    }

    #applyHighlightEntry(hl) {
        const style = HIGHLIGHT_STYLES[hl.color] || HIGHLIGHT_STYLES.yellow
        const targets = []
        let pos = 0
        const walker = document.createTreeWalker(this.#textContainer, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const len = node.nodeValue.length
            const nodeStart = pos
            const nodeEnd = pos + len
            pos = nodeEnd
            if (nodeEnd <= hl.start || nodeStart >= hl.end) continue
            if (node.parentElement?.closest?.('.katex')) continue
            targets.push({
                node,
                from: Math.max(0, hl.start - nodeStart),
                to: Math.min(len, hl.end - nodeStart),
            })
        }
        for (const { node, from, to } of targets) {
            let target = node
            if (from > 0) target = target.splitText(from)
            if (to - from < target.nodeValue.length) target.splitText(to - from)
            const mark = document.createElement('mark')
            mark.className = 'ai-highlight'
            mark.dataset.hlId = hl.id
            Object.assign(mark.style, style)
            target.parentNode.insertBefore(mark, target)
            mark.appendChild(target)
        }
    }

    #applyHighlights() {
        for (const hl of this.#currentHighlights) {
            this.#applyHighlightEntry(hl)
        }
    }

    addHighlight(range, color = 'yellow') {
        const offsets = this.#getRangeOffsets(range)
        if (!offsets) return null
        const hl = {
            id: `hl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            start: offsets.start,
            end: offsets.end,
            color,
            text: range.toString().trim(),
            created: new Date().toISOString(),
        }
        this.#currentHighlights.push(hl)
        this.#applyHighlightEntry(hl)
        document.getSelection()?.removeAllRanges()
        return { pageKey: this.#currentPageKey, highlight: hl }
    }

    removeHighlight(id) {
        this.#currentHighlights = this.#currentHighlights.filter(h => h.id !== id)
        for (const mark of this.#textContainer.querySelectorAll(`mark.ai-highlight[data-hl-id="${CSS.escape(id)}"]`)) {
            const parent = mark.parentNode
            while (mark.firstChild) parent.insertBefore(mark.firstChild, mark)
            mark.remove()
            parent.normalize()
        }
    }

    getTextFromRange(range) {
        const offsets = this.#getRangeOffsets(range)
        const full = this.#textContainer.innerText || this.#textContainer.textContent || ''
        if (!offsets) return full
        const fullRaw = this.#textContainer.textContent || ''
        return fullRaw.slice(offsets.start).replace(/\s+/g, ' ').trim()
    }

    #makeImageFigure(imgData) {
        const fig = document.createElement('figure')
        fig.className = 'ai-figure'
        const img = document.createElement('img')
        img.className = 'ai-page-image'
        img.src = imgData.displaySrc
        img.alt = imgData.alt || ''
        img.addEventListener('load', () => this.reFit(), { once: true })
        img.addEventListener('dblclick', () => {
            if (!this.#onShowImage || !imgData.displaySrc) return
            const match = imgData.displaySrc.match(/^data:([^;]+);base64,(.+)$/)
            if (match) this.#onShowImage({ mimetype: match[1], base64: match[2] })
        })
        fig.append(img)
        return fig
    }

    #renderContent(text, images) {
        this.#textContainer.replaceChildren()
        const imageMap = new Map(images.map(img => [img.id, img]))
        const placedIds = new Set()

        const rawBlocks = text.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean)

        for (const block of rawBlocks) {
            const pieces = block.split(IMAGE_TAG_RE).map(s => s.trim()).filter(Boolean)
            for (const piece of pieces) {
                const tagMatch = piece.match(/^\[\[\s*(IMAGE_\d+)\s*\]\]$/)
                if (tagMatch) {
                    const id = tagMatch[1]
                    const imgData = imageMap.get(id)
                    if (imgData && !placedIds.has(id)) {
                        this.#textContainer.append(this.#makeImageFigure(imgData))
                        placedIds.add(id)
                    }
                    continue
                }

                const mathMatch = piece.match(DISPLAY_MATH_BLOCK_RE)
                if (mathMatch) {
                    const div = document.createElement('div')
                    div.className = 'ai-math-block'
                    appendFormattedText(div, piece, document)
                    this.#textContainer.append(div)
                    continue
                }

                const p = document.createElement('p')
                appendFormattedText(p, piece, document)
                this.#textContainer.append(p)
            }
        }

        // Fallback: if the model omitted any page image tag, append it cleanly
        for (const imgData of images) {
            if (!placedIds.has(imgData.id)) {
                this.#textContainer.append(this.#makeImageFigure(imgData))
                placedIds.add(imgData.id)
            }
        }
    }

    showError(message) {
        this.#element.hidden = false
        this.#skeletonContainer.hidden = true
        this.#textContainer.hidden = true
        this.#errorContainer.hidden = false
        this.#errorMsg.textContent = message || 'Unable to load simplified page.'
    }

    hide() {
        this.#element.hidden = true
    }

    isVisible() {
        return !this.#element.hidden
    }

    isReady() {
        return !this.#element.hidden && !this.#textContainer.hidden
    }

    get textContainer() {
        return this.#textContainer
    }

    get pageKey() {
        return this.#currentPageKey
    }

    scrollToRange(range) {
        if (!this.isReady() || !range) return
        const pageWidth = this.#content.clientWidth
        if (pageWidth <= 0) return
        const rects = range.getClientRects()
        const rect = Array.from(rects).find(r => r.width > 0 && r.height > 0) || rects[0]
        if (!rect) return
        const contentRect = this.#content.getBoundingClientRect()
        const relLeft = rect.left - contentRect.left + this.#content.scrollLeft
        const targetSub = Math.max(0, Math.min(this.#subPageCount - 1, Math.floor(relLeft / pageWidth)))
        if (targetSub !== this.#subPage) {
            this.#subPage = targetSub
            this.#content.scrollLeft = this.#subPage * pageWidth
        }
    }

    #updatePagination() {
        const pageWidth = this.#content.clientWidth
        if (pageWidth <= 0) return
        this.#textContainer.style.columnWidth = `${pageWidth}px`
        this.#textContainer.style.columnGap = '0px'
        const totalWidth = this.#textContainer.scrollWidth
        this.#subPageCount = Math.max(1, Math.round(totalWidth / pageWidth))
        if (this.#subPage >= this.#subPageCount) this.#subPage = this.#subPageCount - 1
        if (this.#subPage < 0) this.#subPage = 0
        this.#content.scrollLeft = this.#subPage * pageWidth
    }

    nextSubPage() {
        if (!this.isVisible() || this.#textContainer.hidden) return false
        this.#updatePagination()
        if (this.#subPage < this.#subPageCount - 1) {
            this.#subPage++
            this.#content.scrollLeft = this.#subPage * this.#content.clientWidth
            return true
        }
        return false
    }

    prevSubPage() {
        if (!this.isVisible() || this.#textContainer.hidden) return false
        this.#updatePagination()
        if (this.#subPage > 0) {
            this.#subPage--
            this.#content.scrollLeft = this.#subPage * this.#content.clientWidth
            return true
        }
        return false
    }

    reFit() {
        if (this.#element.hidden || this.#textContainer.hidden) return
        if (!this.#currentText && !this.#currentImages.length) return

        const container = this.#content
        const textElement = this.#textContainer
        const availableHeight = container.clientHeight
        if (availableHeight <= 0) return

        const imgs = textElement.querySelectorAll('.ai-page-image')
        const hasText = this.#currentText.replace(IMAGE_TAG_RE, '').trim().length > 0
        const maxImgHeight = imgs.length
            ? Math.max(120, Math.floor((availableHeight * (hasText ? 0.55 : 0.94)) / imgs.length))
            : availableHeight
        for (const img of imgs) {
            img.style.maxHeight = `${maxImgHeight}px`
        }

        this.#textContainer.style.fontSize = `${this.#baseFontSize}px`
        this.#updatePagination()
    }
}
