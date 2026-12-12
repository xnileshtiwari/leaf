/**
 * Extracts visible page text, surrounding context, MathML-as-LaTeX, and embedded images from the active Foliate range.
 * Assigns stable [[IMAGE_n]] placeholders at exact DOM positions and prepares base64 payloads for multimodal LLM requests.
 */

const MAX_LLM_IMAGE_DIM = 1024
const MAX_IMAGES_PER_PAGE = 6

const BLOCK_TAGS = new Set([
    'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'li', 'blockquote', 'pre', 'figure', 'figcaption', 'tr', 'section', 'article',
])

const blobToDataUrl = blob => new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
})

const mathmlNodeToLatex = node => {
    if (!node) return ''
    if (node.nodeType === 3) return node.nodeValue || ''
    if (node.nodeType !== 1) return ''
    const tag = node.localName.toLowerCase()
    const kids = Array.from(node.children)
    const join = () => Array.from(node.childNodes).map(mathmlNodeToLatex).join('')

    switch (tag) {
        case 'math': {
            const ann = node.querySelector('annotation[encoding*="tex"], annotation[encoding*="latex"]')
            if (ann?.textContent?.trim()) return ann.textContent.trim()
            const alt = node.getAttribute('alttext')
            if (alt?.trim()) return alt.trim()
            return join()
        }
        case 'mfrac': return `\\frac{${mathmlNodeToLatex(kids[0])}}{${mathmlNodeToLatex(kids[1])}}`
        case 'msqrt': return `\\sqrt{${join()}}`
        case 'mroot': return `\\sqrt[${mathmlNodeToLatex(kids[1])}]{${mathmlNodeToLatex(kids[0])}}`
        case 'msup': return `{${mathmlNodeToLatex(kids[0])}}^{${mathmlNodeToLatex(kids[1])}}`
        case 'msub': return `{${mathmlNodeToLatex(kids[0])}}_{${mathmlNodeToLatex(kids[1])}}`
        case 'msubsup':
        case 'munderover':
            return `{${mathmlNodeToLatex(kids[0])}}_{${mathmlNodeToLatex(kids[1])}}^{${mathmlNodeToLatex(kids[2])}}`
        case 'mover': return `{${mathmlNodeToLatex(kids[0])}}^{${mathmlNodeToLatex(kids[1])}}`
        case 'munder': return `{${mathmlNodeToLatex(kids[0])}}_{${mathmlNodeToLatex(kids[1])}}`
        case 'mtext': return `\\text{${node.textContent || ''}}`
        case 'mspace': return ' '
        case 'annotation': return ''
        default: return join()
    }
}

const resizeDataUrlForLLM = dataUrl => new Promise(resolve => {
    const img = new Image()
    img.onload = () => {
        try {
            const w = img.naturalWidth || img.width
            const h = img.naturalHeight || img.height
            if (!w || !h || (w < 16 && h < 16)) { resolve(null); return }
            const scale = Math.min(1, MAX_LLM_IMAGE_DIM / Math.max(w, h))
            const canvas = document.createElement('canvas')
            canvas.width = Math.max(1, Math.round(w * scale))
            canvas.height = Math.max(1, Math.round(h * scale))
            const ctx = canvas.getContext('2d')
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
            const outUrl = canvas.toDataURL('image/jpeg', 0.82)
            const comma = outUrl.indexOf(',')
            resolve({
                mimeType: 'image/jpeg',
                base64: outUrl.slice(comma + 1),
            })
        } catch (_) {
            resolve(null)
        }
    }
    img.onerror = () => resolve(null)
    img.src = dataUrl
})

const extractImagePayload = async (imgEl, id) => {
    try {
        const src = imgEl.getAttribute('src')
            || imgEl.getAttribute('href')
            || imgEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
        if (!src) return null

        let displaySrc = src
        if (!src.startsWith('data:')) {
            const res = await fetch(src)
            const blob = await res.blob()
            displaySrc = await blobToDataUrl(blob)
        }

        const llmImg = await resizeDataUrlForLLM(displaySrc)
        if (!llmImg?.base64) return null

        return {
            id,
            tag: `[[${id}]]`,
            alt: imgEl.getAttribute('alt') || '',
            displaySrc,
            mimeType: llmImg.mimeType,
            base64: llmImg.base64,
        }
    } catch (e) {
        console.warn('Failed to extract page image:', e)
        return null
    }
}

const resolveElementSrc = (node, doc) => {
    const tag = node.localName?.toLowerCase()
    if (tag === 'img') {
        const src = node.getAttribute('src')
        if (!src) return null
        try { return new URL(src, doc?.baseURI || location.href).href } catch (_) { return src }
    }
    if (tag === 'svg') {
        const imageEl = node.querySelector('image')
        if (imageEl) {
            const href = imageEl.getAttribute('href')
                || imageEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
            if (href) {
                try { return new URL(href, doc?.baseURI || location.href).href } catch (_) { return href }
            }
        }
    }
    return null
}

export function getPageIdentity(view, pageOffset = 0) {
    const renderer = view?.renderer
    if (!renderer || renderer.scrolled || !renderer.pages || renderer.pages <= 2) return null
    const targetPage = renderer.page + pageOffset
    const totalPages = renderer.pages - 2
    if (targetPage < 1 || targetPage > totalPages) return null

    const contents = renderer.getContents?.()?.[0]
    const section = contents?.index ?? view?.lastLocation?.section?.current ?? view?.lastLocation?.index ?? 0
    const doc = contents?.doc
    let fontSig = ''
    try {
        if (doc?.body) {
            const cs = doc.defaultView.getComputedStyle(doc.body)
            fontSig = `${cs.fontSize}|${cs.lineHeight}`
        }
    } catch (_) {}

    const layoutSig = `${Math.round(renderer.size || 0)}x${Math.round(window.innerHeight)}|${fontSig}`
    return {
        pageId: `sec${section}:p${targetPage}/${totalPages}:${layoutSig}`,
        section,
        page: targetPage,
        totalPages,
        layoutSig,
    }
}

export function getAheadPageIds(view, count) {
    const n = Math.max(0, Math.round(count || 0))
    const list = []
    for (let offset = 1; offset <= n; offset++) {
        const info = getPageIdentity(view, offset)
        if (!info) break
        list.push({ offset, ...info })
    }
    return list
}

async function extractRangeData(range, doc, pageKey = '', pageId = '', layoutSig = '') {
    const expandedRange = range.cloneRange()
    try {
        if (expandedRange.startContainer.nodeType === 1 && expandedRange.startOffset === 0
            && ['img', 'svg', 'math'].includes(expandedRange.startContainer.localName?.toLowerCase())) {
            expandedRange.setStartBefore(expandedRange.startContainer)
        }
        if (expandedRange.endContainer.nodeType === 1 && expandedRange.endOffset === 0
            && expandedRange.endContainer !== doc?.body) {
            expandedRange.setEndAfter(expandedRange.endContainer)
        }
    } catch (_) {}
    const fragment = expandedRange.cloneContents()

    const rawImages = []
    const parts = []

    const walk = node => {
        if (!node) return
        if (node.nodeType === 3) {
            parts.push(node.nodeValue || '')
            return
        }
        if (node.nodeType !== 1 && node.nodeType !== 11) return

        const tag = node.localName?.toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'noscript') return

        if (tag === 'math') {
            const tex = mathmlNodeToLatex(node).trim()
            if (tex) {
                const isBlock = node.getAttribute('display') === 'block'
                parts.push(isBlock ? `\n\n$$${tex}$$\n\n` : `$${tex}$`)
            }
            return
        }

        if (node.dataset?.latex) {
            const tex = node.dataset.latex.trim()
            if (tex) {
                const isBlock = node.dataset.display === '1'
                parts.push(isBlock ? `\n\n$$${tex}$$\n\n` : `$${tex}$`)
            }
            return
        }

        if (tag === 'img' || (tag === 'svg' && node.querySelector('image'))) {
            const resolvedSrc = resolveElementSrc(node, doc)
            if (resolvedSrc && rawImages.length < MAX_IMAGES_PER_PAGE) {
                const id = `IMAGE_${rawImages.length + 1}`
                const cloneImg = document.createElement('img')
                cloneImg.setAttribute('src', resolvedSrc)
                cloneImg.setAttribute('alt', node.getAttribute('alt') || '')
                rawImages.push({ id, el: cloneImg })
                parts.push(`\n\n[[${id}]]\n\n`)
            }
            return
        }

        if (tag === 'br') {
            parts.push('\n')
            return
        }

        const isBlock = BLOCK_TAGS.has(tag)
        if (isBlock) parts.push('\n\n')
        for (const child of node.childNodes) walk(child)
        if (isBlock) parts.push('\n\n')
    }

    walk(fragment)

    const images = []
    const failedTags = new Set()
    for (const item of rawImages) {
        const payload = await extractImagePayload(item.el, item.id)
        if (payload) images.push(payload)
        else failedTags.add(`[[${item.id}]]`)
    }

    let currentText = parts.join('')
    for (const tag of failedTags) currentText = currentText.replaceAll(tag, '')
    currentText = currentText
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()

    let prevText = ''
    let nextText = ''
    if (doc?.body) {
        try {
            const prevRange = doc.createRange()
            prevRange.setStart(doc.body, 0)
            prevRange.setEnd(range.startContainer, range.startOffset)
            prevText = prevRange.toString().slice(-1200)
        } catch (_) {}

        try {
            const nextRange = doc.createRange()
            nextRange.setStart(range.endContainer, range.endOffset)
            nextRange.setEnd(doc.body, doc.body.childNodes.length)
            nextText = nextRange.toString().slice(0, 1200)
        } catch (_) {}
    }

    return { currentText, prevText, nextText, pageKey, pageId, layoutSig, images }
}

export async function extractCurrentPageData(view) {
    try {
        const loc = view?.lastLocation
        const range = loc?.range
        if (!range) return null
        const doc = range.startContainer?.ownerDocument
            || view?.renderer?.getContents?.()?.[0]?.doc
        const pageKey = `${loc?.section?.current ?? loc?.index ?? 0}_${loc?.cfi ?? loc?.fraction ?? 'cur'}`
        const info = getPageIdentity(view, 0)
        return extractRangeData(range, doc, pageKey, info?.pageId || '', info?.layoutSig || '')
    } catch (e) {
        console.warn('extractCurrentPageData error:', e)
        return null
    }
}

export async function extractPageAtOffset(view, pageOffset) {
    try {
        const renderer = view?.renderer
        const info = getPageIdentity(view, pageOffset)
        if (!renderer || !info) return null
        const doc = renderer.getContents?.()?.[0]?.doc
        if (!doc?.body) return null
        const targetRange = renderer.getPageRange?.(info.page)
        if (!targetRange) return null
        return extractRangeData(targetRange, doc, info.pageId, info.pageId, info.layoutSig)
    } catch (e) {
        console.warn('extractPageAtOffset error:', e)
        return null
    }
}
