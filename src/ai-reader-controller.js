/**
 * Coordinates AI-assisted reading between the Foliate book viewer, LLM service, and reader webview.
 * Deduplicates relocate events by location and content hash, supervises LaTeX/image prompts, and manages single-page layout.
 */

import GLib from 'gi://GLib'
import * as utils from './utils.js'
import { aiSettings, PROVIDERS } from './ai-reader-settings.js'
import { llmService } from './ai-llm-service.js'
import { aiPageCache } from './ai-page-cache.js'
import { buildSimplificationPrompts, buildDefinePrompts } from './ai-prompt-builder.js'
import { formatLanguageMap, formatAuthors } from './book-info.js'

const SETTLE_DELAY_MS = 60

const hashString = str => {
    let h = 2166136261
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i)
        h = Math.imul(h, 16777619)
    }
    return `h_${(h >>> 0).toString(36)}`
}

export class AIReaderController {
    #viewer
    #book
    #enabled = false
    #savedScrolled = false
    #savedColumnCount = 2
    #currentRelocateDetail = null
    #activeBookKey = ''
    #requestSeq = 0
    #settleTimerId = 0
    #inFlightPageKey = null
    #lastRenderedPageKey = null
    #lastRenderedContentHash = null
    #lastSettingsSig = ''
    #highlightStorage = new utils.JSONStorage(pkg.configdir, 'ai-highlights', 1)

    constructor(viewer) {
        this.#viewer = viewer
        this.#enabled = false
        this.#lastSettingsSig = this.#getSettingsSig()
        aiSettings.subscribe(() => {
            const sig = this.#getSettingsSig()
            if (sig !== this.#lastSettingsSig) {
                this.#lastSettingsSig = sig
                aiPageCache.clearBook(this.#activeBookKey)
                this.#lastRenderedPageKey = null
                this.#lastRenderedContentHash = null
                this.#inFlightPageKey = null
                if (this.#enabled && this.#book && this.#currentRelocateDetail) {
                    this.#scheduleRelocate(this.#currentRelocateDetail, SETTLE_DELAY_MS)
                }
            }
        })
        aiSettings.onCacheClear(() => {
            aiPageCache.clearAll()
            this.#lastRenderedPageKey = null
            this.#lastRenderedContentHash = null
            this.#inFlightPageKey = null
            if (this.#enabled && this.#book && this.#currentRelocateDetail) {
                this.#scheduleRelocate(this.#currentRelocateDetail, SETTLE_DELAY_MS)
            }
        })
    }

    #getSettingsSig() {
        const s = aiSettings.getAll()
        const lvl = s.simplificationLevel || 'medium'
        const lvlPrompt = s.levelPrompts?.[lvl] || ''
        return `${s.betterSimplification}|${lvl}|${s.temperature}|${s.customSystemPrompt}|${lvlPrompt}`
    }

    getHighlights(pageKey) {
        if (!this.#activeBookKey || !pageKey) return []
        const bookMap = this.#highlightStorage.get(this.#activeBookKey, {})
        return Array.isArray(bookMap[pageKey]) ? bookMap[pageKey] : []
    }

    addHighlight(pageKey, hl) {
        if (!this.#activeBookKey || !pageKey || !hl) return
        const bookMap = { ...this.#highlightStorage.get(this.#activeBookKey, {}) }
        const list = Array.isArray(bookMap[pageKey]) ? [...bookMap[pageKey]] : []
        list.push(hl)
        bookMap[pageKey] = list
        this.#highlightStorage.set(this.#activeBookKey, bookMap)
    }

    removeHighlight(pageKey, id) {
        if (!this.#activeBookKey || !pageKey || !id) return
        const bookMap = { ...this.#highlightStorage.get(this.#activeBookKey, {}) }
        const list = Array.isArray(bookMap[pageKey]) ? bookMap[pageKey].filter(h => h.id !== id) : []
        bookMap[pageKey] = list
        this.#highlightStorage.set(this.#activeBookKey, bookMap)
    }

    async defineTerm({ term, prevParagraph = '', currentParagraph = '', nextParagraph = '' }) {
        const settings = aiSettings.getAll()
        const provider = settings.provider || 'google'
        const model = settings.defineModel?.trim() || settings.model || PROVIDERS[provider]?.defaultModel || ''
        const apiKey = aiSettings.getApiKey(provider)
        const customBaseUrl = settings.customBaseUrl || ''
        const temperature = typeof settings.temperature === 'number' ? settings.temperature : 0.3

        const meta = this.#book?.metadata || {}
        const title = formatLanguageMap(meta.title) || 'Book'
        const author = formatAuthors(meta) || 'Unknown'
        const editionParts = [
            formatLanguageMap(meta.subtitle),
            formatLanguageMap(meta.publisher),
            meta.published ? String(meta.published) : '',
        ].filter(Boolean)
        const edition = editionParts.join(', ')
        const chapterTitle = this.#currentRelocateDetail?.tocItem?.label || ''

        const { systemPrompt, userPrompt } = buildDefinePrompts({
            term, title, author, edition, chapterTitle,
            prevParagraph, currentParagraph, nextParagraph,
            customDefinePrompt: settings.customDefinePrompt || '',
        })

        return llmService.generateSimplification({
            provider,
            model,
            apiKey,
            customBaseUrl,
            systemPrompt,
            userPrompt,
            temperature,
        })
    }

    async #exec(func, params) {
        if (typeof this.#viewer.exec === 'function') return this.#viewer.exec(func, params)
        if (typeof this.#viewer.webView?.exec === 'function') return this.#viewer.webView.exec(func, params)
        throw new Error('No exec method available on viewer')
    }

    #cancelSettleTimer() {
        if (this.#settleTimerId) {
            GLib.source_remove(this.#settleTimerId)
            this.#settleTimerId = 0
        }
    }

    #makePageKey(detail) {
        return detail?.pageInfo?.pageId
            || `${detail?.section?.current ?? detail?.index ?? 0}_${detail?.cfi ?? detail?.fraction ?? 'cur'}`
    }

    #hashContent(text, images = [], layoutSig = '') {
        const imgSig = images.map(i => `${i.id}:${i.displaySrc?.length ?? 0}`).join(',')
        return hashString(`${this.#lastSettingsSig}||${layoutSig}||${(text || '').trim()}||${imgSig}`)
    }

    setBook(book, key) {
        this.#book = book
        this.#activeBookKey = key || book?.metadata?.title || 'book'
        this.#cancelSettleTimer()
        this.#lastRenderedPageKey = null
        this.#lastRenderedContentHash = null
        this.#inFlightPageKey = null
        aiPageCache.clearBook(this.#activeBookKey)
        if (this.#enabled) this.#activate()
    }

    get enabled() {
        return this.#enabled
    }

    set enabled(value) {
        if (this.#enabled === value) return
        this.#enabled = value
        if (this.#enabled) this.#activate()
        else this.#deactivate()
    }

    #activate() {
        const provider = aiSettings.get('provider') || 'google'
        const apiKey = aiSettings.getApiKey(provider)
        if (!apiKey && provider !== 'custom') {
            this.#viewer.notifyMissingApiKey?.(provider)
            this.#enabled = false
            return
        }

        this.#savedScrolled = this.#viewer.viewSettings.scrolled
        this.#savedColumnCount = this.#viewer.viewSettings['max-column-count']

        const layoutChanged = this.#savedScrolled !== false || this.#savedColumnCount !== 1
        if (this.#savedScrolled !== false) this.#viewer.viewSettings.scrolled = false
        if (this.#savedColumnCount !== 1) this.#viewer.viewSettings['max-column-count'] = 1

        this.#lastRenderedPageKey = null
        this.#lastRenderedContentHash = null

        if (this.#currentRelocateDetail) {
            // If layout changed, wait briefly so the single-column relocate event settles first
            this.#scheduleRelocate(this.#currentRelocateDetail, layoutChanged ? 160 : SETTLE_DELAY_MS)
        }
    }

    #deactivate() {
        this.#cancelSettleTimer()
        this.#requestSeq++
        this.#inFlightPageKey = null
        this.#lastRenderedPageKey = null
        this.#lastRenderedContentHash = null

        this.#viewer.viewSettings.scrolled = this.#savedScrolled
        this.#viewer.viewSettings['max-column-count'] = this.#savedColumnCount

        aiPageCache.clearPending()
        this.#exec('reader.hideAIOverlay').catch(e => console.error(e))
    }

    #simplifyPage({ pageKey, contentHash, currentText, prevText, nextText, chapterTitle, images }) {
        const settings = aiSettings.getAll()
        const provider = settings.provider || 'google'
        const model = settings.model || PROVIDERS[provider]?.defaultModel || ''
        const apiKey = aiSettings.getApiKey(provider)
        const customBaseUrl = settings.customBaseUrl || ''
        const betterSimplification = settings.betterSimplification ?? true
        const simplificationLevel = settings.simplificationLevel || 'medium'
        const temperature = typeof settings.temperature === 'number' ? settings.temperature : 0.3
        const customSystemPrompt = settings.customSystemPrompt || ''
        const customLevelPrompts = settings.levelPrompts || {}

        const title = formatLanguageMap(this.#book?.metadata?.title) || 'Book'
        const author = formatAuthors(this.#book?.metadata) || 'Unknown'

        const { systemPrompt, userPrompt } = buildSimplificationPrompts({
            title, author, chapterTitle, currentText, prevText, nextText,
            betterSimplification, simplificationLevel, customSystemPrompt, customLevelPrompts, images,
        })

        const promise = llmService.generateSimplification({
            provider,
            model,
            apiKey,
            customBaseUrl,
            systemPrompt,
            userPrompt,
            temperature,
            images,
        }).then(text => ({ text, images, contentHash }))

        aiPageCache.setPending(this.#activeBookKey, [pageKey, contentHash], promise)
        return promise
    }

    handleRelocate(detail) {
        this.#currentRelocateDetail = detail
        if (!this.#enabled || !this.#book) return

        const pageKey = this.#makePageKey(detail)

        // Same page already displayed: only sync layout, never re-hit API
        if (pageKey === this.#lastRenderedPageKey && !this.#settleTimerId) {
            this.#exec('reader.syncAILayout').catch(() => {})
            return
        }

        // Instant cache hit by location key
        const cached = aiPageCache.get(this.#activeBookKey, pageKey)
        if (cached) {
            this.#cancelSettleTimer()
            this.#requestSeq++
            this.#inFlightPageKey = null
            this.#lastRenderedPageKey = pageKey
            this.#lastRenderedContentHash = cached.contentHash ?? null
            this.#exec('reader.showAISimplified', {
                ...cached, pageKey, highlights: this.getHighlights(pageKey),
            }).catch(e => console.error(e))
            this.#prefetchAheadPages(detail, this.#requestSeq)
            return
        }

        // Already processing this exact page
        if (this.#inFlightPageKey === pageKey) return

        this.#scheduleRelocate(detail, SETTLE_DELAY_MS)
    }

    #scheduleRelocate(detail, delayMs) {
        this.#cancelSettleTimer()
        const seq = ++this.#requestSeq
        this.#settleTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this.#settleTimerId = 0
            this.#processRelocate(detail, seq).catch(e => console.error('AI processRelocate error:', e))
            return GLib.SOURCE_REMOVE
        })
    }

    async #processRelocate(detail, seq) {
        if (!this.#enabled || seq !== this.#requestSeq) return

        const pageKey = this.#makePageKey(detail)
        this.#inFlightPageKey = pageKey

        try {
            // Re-check cache in case a prefetch finished during settle delay
            const cachedNow = aiPageCache.get(this.#activeBookKey, pageKey)
            if (cachedNow) {
                this.#lastRenderedPageKey = pageKey
                this.#lastRenderedContentHash = cachedNow.contentHash ?? null
                await this.#exec('reader.showAISimplified', {
                    ...cachedNow, pageKey, highlights: this.getHighlights(pageKey),
                })
                this.#prefetchAheadPages(detail, seq)
                return
            }

            // Re-use an already in-flight prefetch for this exact pageId without re-extracting
            const pendingById = aiPageCache.getPending(this.#activeBookKey, pageKey)
            if (pendingById) {
                await this.#exec('reader.showAILoading')
                const result = await pendingById
                aiPageCache.set(this.#activeBookKey, [pageKey, result.contentHash], result)
                if (!this.#enabled || seq !== this.#requestSeq) return
                this.#lastRenderedPageKey = pageKey
                this.#lastRenderedContentHash = result.contentHash ?? null
                await this.#exec('reader.showAISimplified', {
                    ...result, pageKey, highlights: this.getHighlights(pageKey),
                })
                this.#prefetchAheadPages(detail, seq)
                return
            }

            const pageData = await this.#exec('reader.getCurrentPageTextData')
            if (!this.#enabled || seq !== this.#requestSeq) return

            const resolvedKey = pageData?.pageId || pageKey
            const layoutSig = pageData?.layoutSig || detail?.pageInfo?.layoutSig || ''
            const currentText = pageData?.currentText || ''
            const images = pageData?.images || []
            if (!currentText && !images.length) {
                this.#lastRenderedPageKey = resolvedKey
                await this.#exec('reader.showAISimplified', { text: '', images: [] })
                return
            }

            const contentHash = this.#hashContent(currentText, images, layoutSig)

            // Same visible content already displayed even if CFI shifted slightly
            if (contentHash === this.#lastRenderedContentHash && this.#lastRenderedPageKey) {
                const existing = aiPageCache.get(this.#activeBookKey, contentHash)
                if (existing) aiPageCache.set(this.#activeBookKey, [resolvedKey, pageKey], existing)
                this.#lastRenderedPageKey = resolvedKey
                await this.#exec('reader.syncAILayout')
                return
            }

            // Cache hit by resolved pageId or content hash
            const cachedByContent = aiPageCache.get(this.#activeBookKey, resolvedKey)
                || aiPageCache.get(this.#activeBookKey, contentHash)
            if (cachedByContent) {
                aiPageCache.set(this.#activeBookKey, [resolvedKey, pageKey], cachedByContent)
                this.#lastRenderedPageKey = resolvedKey
                this.#lastRenderedContentHash = contentHash
                await this.#exec('reader.showAISimplified', {
                    ...cachedByContent, pageKey: resolvedKey, highlights: this.getHighlights(resolvedKey),
                })
                this.#prefetchAheadPages(detail, seq)
                return
            }

            // Image-only page (no meaningful prose to simplify): render directly without hitting API
            const textWithoutTags = currentText.replace(/\[\[IMAGE_\d+\]\]/g, '').trim()
            if (images.length > 0 && textWithoutTags.length < 15) {
                const directResult = { text: currentText, images, contentHash }
                aiPageCache.set(this.#activeBookKey, [resolvedKey, pageKey, contentHash], directResult)
                this.#lastRenderedPageKey = resolvedKey
                this.#lastRenderedContentHash = contentHash
                await this.#exec('reader.showAISimplified', {
                    ...directResult, pageKey: resolvedKey, highlights: this.getHighlights(resolvedKey),
                })
                this.#prefetchAheadPages(detail, seq)
                return
            }

            await this.#exec('reader.showAILoading')

            let promise = aiPageCache.getPending(this.#activeBookKey, resolvedKey)
                || aiPageCache.getPending(this.#activeBookKey, pageKey)
                || aiPageCache.getPending(this.#activeBookKey, contentHash)
            if (!promise) {
                promise = this.#simplifyPage({
                    pageKey: resolvedKey,
                    contentHash,
                    currentText,
                    prevText: pageData.prevText || '',
                    nextText: pageData.nextText || '',
                    chapterTitle: detail?.tocItem?.label || '',
                    images,
                })
            }

            const result = await promise
            aiPageCache.set(this.#activeBookKey, [resolvedKey, pageKey, contentHash], result)

            if (!this.#enabled || seq !== this.#requestSeq) return

            this.#lastRenderedPageKey = resolvedKey
            this.#lastRenderedContentHash = contentHash
            await this.#exec('reader.showAISimplified', {
                ...result, pageKey: resolvedKey, highlights: this.getHighlights(resolvedKey),
            })
            this.#prefetchAheadPages(detail, seq)
        } catch (e) {
            console.error('AI simplification error:', e)
            if (this.#enabled && seq === this.#requestSeq) {
                await this.#exec('reader.showAIError', { message: e.message }).catch(() => {})
            }
        } finally {
            if (this.#inFlightPageKey === pageKey) {
                this.#inFlightPageKey = null
            }
        }
    }

    async #prefetchAheadPages(detail, seq) {
        if (!this.#enabled || seq !== this.#requestSeq) return
        const rawCount = aiSettings.get('prefetchPages')
        const count = Math.max(0, Math.round(typeof rawCount === 'number' ? rawCount : 2))
        if (count <= 0) return

        try {
            const ahead = await this.#exec('reader.getAheadPageIds', { count })
            if (!this.#enabled || seq !== this.#requestSeq || !Array.isArray(ahead)) return

            for (const entry of ahead) {
                if (!this.#enabled || seq !== this.#requestSeq) break
                const { offset, pageId } = entry
                if (!pageId) continue
                if (aiPageCache.has(this.#activeBookKey, pageId)
                    || aiPageCache.getPending(this.#activeBookKey, pageId)) continue

                const nextData = await this.#exec('reader.getPageTextDataAtOffset', { offset })
                if (!this.#enabled || seq !== this.#requestSeq || !nextData) break

                const nextText = nextData.currentText || ''
                const nextImages = nextData.images || []
                if (!nextText && !nextImages.length) continue

                const textWithoutTags = nextText.replace(/\[\[IMAGE_\d+\]\]/g, '').trim()
                if (nextImages.length > 0 && textWithoutTags.length < 15) continue

                const targetId = nextData.pageId || pageId
                const nextHash = this.#hashContent(nextText, nextImages, nextData.layoutSig || '')
                if (aiPageCache.has(this.#activeBookKey, targetId)
                    || aiPageCache.has(this.#activeBookKey, nextHash)
                    || aiPageCache.getPending(this.#activeBookKey, targetId)
                    || aiPageCache.getPending(this.#activeBookKey, nextHash)) continue

                try {
                    await this.#simplifyPage({
                        pageKey: targetId,
                        contentHash: nextHash,
                        currentText: nextText,
                        prevText: nextData.prevText || '',
                        nextText: nextData.nextText || '',
                        chapterTitle: detail?.tocItem?.label || '',
                        images: nextImages,
                    })
                } catch (_) {}
            }
        } catch (_) {}
    }
}
