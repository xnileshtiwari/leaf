const pdfjsPath = path => new URL(`vendor/pdfjs/${path}`, import.meta.url).toString()

import './vendor/pdfjs/pdf.mjs'
import { buildPdfSectionHtml } from '../reader/pdf-markdown.js'
const pdfjsLib = globalThis.pdfjsLib
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsPath('pdf.worker.mjs')

const renderCoverBlob = async page => {
    const viewport = page.getViewport({ scale: 1 })
    const canvas = document.createElement('canvas')
    canvas.height = viewport.height
    canvas.width = viewport.width
    const canvasContext = canvas.getContext('2d')
    await page.render({ canvasContext, viewport }).promise
    return new Promise(resolve => canvas.toBlob(resolve))
}

const makeTOCItem = item => ({
    label: item.title,
    href: JSON.stringify(item.dest),
    subitems: item.items.length ? item.items.map(makeTOCItem) : null,
})

export const makePDF = async file => {
    const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
    transport.requestDataRange = (begin, end) => {
        file.slice(begin, end).arrayBuffer().then(chunk => {
            transport.onDataRange(begin, chunk)
        })
    }
    const pdf = await pdfjsLib.getDocument({
        range: transport,
        cMapUrl: pdfjsPath('cmaps/'),
        standardFontDataUrl: pdfjsPath('standard_fonts/'),
        isEvalSupported: false,
    }).promise

    const book = {
        _isPdfOcr: true,
        _pdfTotalPages: pdf.numPages,
    }

    const { metadata, info } = await pdf.getMetadata() ?? {}
    const fallbackTitle = (file.name || '').replace(/\.pdf$/i, '')
    book.metadata = {
        title: metadata?.get('dc:title') || info?.Title || fallbackTitle,
        author: metadata?.get('dc:creator') ?? info?.Author,
        contributor: metadata?.get('dc:contributor'),
        description: metadata?.get('dc:description') ?? info?.Subject,
        language: metadata?.get('dc:language'),
        publisher: metadata?.get('dc:publisher'),
        subject: metadata?.get('dc:subject'),
        identifier: metadata?.get('dc:identifier'),
        source: metadata?.get('dc:source'),
        rights: metadata?.get('dc:rights'),
    }

    const outline = await pdf.getOutline()
    book.toc = outline?.length
        ? outline.map(makeTOCItem)
        : Array.from({ length: pdf.numPages }, (_, i) => ({
            label: `Page ${i + 1}`,
            href: JSON.stringify({ pageIndex: i }),
        }))

    const cache = new Map()
    const makeHtmlBlobUrl = html => URL.createObjectURL(new Blob([html], { type: 'text/html' }))

    book._setPdfSectionMarkdown = (pageNum, markdown) => {
        const idx = pageNum - 1
        const prev = cache.get(idx)
        if (prev) URL.revokeObjectURL(prev)
        const html = buildPdfSectionHtml({
            pageNum,
            totalPages: pdf.numPages,
            markdown,
            loading: false,
        })
        cache.set(idx, makeHtmlBlobUrl(html))
    }

    book.sections = Array.from({ length: pdf.numPages }).map((_, i) => {
        const pageNum = i + 1
        return {
            id: i,
            load: async () => {
                const cachedUrl = cache.get(i)
                if (cachedUrl) return cachedUrl
                const cachedMd = await globalThis.pdfOcr?.getCached?.(pageNum)
                if (typeof cachedMd === 'string' && cachedMd.length > 0) {
                    const url = makeHtmlBlobUrl(buildPdfSectionHtml({
                        pageNum,
                        totalPages: pdf.numPages,
                        markdown: cachedMd,
                        loading: false,
                    }))
                    cache.set(i, url)
                    return url
                }
                return makeHtmlBlobUrl(buildPdfSectionHtml({
                    pageNum,
                    totalPages: pdf.numPages,
                    loading: true,
                }))
            },
            createDocument: async () => {
                const cachedMd = await globalThis.pdfOcr?.getCached?.(pageNum)
                const html = buildPdfSectionHtml({
                    pageNum,
                    totalPages: pdf.numPages,
                    markdown: cachedMd || '',
                    loading: !cachedMd,
                })
                return new DOMParser().parseFromString(html, 'text/html')
            },
            size: 1000,
        }
    })
    book.isExternal = uri => /^\w+:/i.test(uri)
    book.resolveHref = async href => {
        const parsed = JSON.parse(href)
        if (parsed && typeof parsed === 'object' && typeof parsed.pageIndex === 'number')
            return { index: parsed.pageIndex }
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        const index = await pdf.getPageIndex(dest[0])
        return { index }
    }
    book.splitTOCHref = async href => {
        const parsed = JSON.parse(href)
        if (parsed && typeof parsed === 'object' && typeof parsed.pageIndex === 'number')
            return [parsed.pageIndex, null]
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        const index = await pdf.getPageIndex(dest[0])
        return [index, null]
    }
    book.getTOCFragment = doc => doc.documentElement
    book.getCover = async () => renderCoverBlob(await pdf.getPage(1))
    book.destroy = () => {
        for (const url of cache.values()) URL.revokeObjectURL(url)
        cache.clear()
        return pdf.destroy()
    }
    return book
}
