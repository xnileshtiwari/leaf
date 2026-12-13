/**
 * Kokoro-FastAPI local TTS read-along engine.
 *
 * Verified against http://localhost:8880/dev/captioned_speech:
 * 1. `start_time` / `end_time` are REQUEST-RELATIVE (cumulative across streamed
 *    chunks within a single request — they do NOT reset to 0 on each chunk).
 * 2. `response_format: "pcm"` works on `/dev/captioned_speech` and streams
 *    24000 Hz, 16-bit signed little-endian mono PCM base64-encoded per NDJSON line.
 */

const SAMPLE_RATE = 24000
const PARAGRAPH_GAP_SEC = 0.4
const STARTUP_MIN_CHUNKS = 2
const STARTUP_MIN_SEC = 4.5
const UNDERRUN_LOW_SEC = 1.5
const UNDERRUN_REFILL_SEC = 3.5
const MAX_AHEAD_SEC = 10
const RESUME_FETCH_AHEAD_SEC = 7
const TARGET_MIN_CHARS = 400
const TARGET_MAX_CHARS = 1200
const FIRST_CHUNK_MAX_CHARS = 260

const BLOCK_TAGS = new Set([
    'article', 'aside', 'blockquote', 'caption', 'dd', 'details', 'dialog',
    'div', 'dt', 'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'li', 'p', 'pre', 'td', 'th',
])

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'math', 'audio', 'video'])

const normalizeWord = s => (s || '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')

const isPunctuationOnly = s => !normalizeWord(s)

const sleep = (ms, signal) => new Promise(resolve => {
    if (signal?.aborted) return resolve()
    const id = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(id); resolve() }, { once: true })
})

function extractWordsFromRange(doc, range, lang = 'en') {
    const walker = doc.createTreeWalker(
        range.commonAncestorContainer,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        {
            acceptNode: node => {
                if (node.nodeType === 1) {
                    if (SKIP_TAGS.has(node.localName?.toLowerCase()))
                        return NodeFilter.FILTER_REJECT
                    return NodeFilter.FILTER_SKIP
                }
                return NodeFilter.FILTER_ACCEPT
            },
        },
    )
    const nodes = []
    if (range.commonAncestorContainer.nodeType === 3) {
        nodes.push(range.commonAncestorContainer)
    } else {
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            try {
                if (range.intersectsNode(n)) nodes.push(n)
            } catch (_) {}
        }
    }
    if (!nodes.length) return { text: '', words: [] }

    const pieces = []
    for (const node of nodes) {
        const val = node.nodeValue || ''
        const start = node === range.startContainer ? range.startOffset : 0
        const end = node === range.endContainer ? range.endOffset : val.length
        if (end > start) pieces.push({ node, start, slice: val.slice(start, end) })
    }
    if (!pieces.length) return { text: '', words: [] }

    const raw = pieces.map(p => p.slice).join('')
    const segmenter = new Intl.Segmenter(lang || 'en', { granularity: 'word' })
    const words = []
    let pIdx = 0
    let pSum = pieces[0].slice.length

    const locate = charIdx => {
        while (pIdx < pieces.length - 1 && charIdx >= pSum) {
            pIdx++
            pSum += pieces[pIdx].slice.length
        }
        const pieceStart = pSum - pieces[pIdx].slice.length
        return { node: pieces[pIdx].node, offset: pieces[pIdx].start + (charIdx - pieceStart) }
    }

    for (const { index, segment, isWordLike } of segmenter.segment(raw)) {
        if (!isWordLike) continue
        const norm = normalizeWord(segment)
        if (!norm) continue
        const s = locate(index)
        const e = locate(index + segment.length - 1)
        const r = doc.createRange()
        r.setStart(s.node, s.offset)
        r.setEnd(e.node, e.offset + 1)
        words.push({
            text: segment,
            norm,
            range: r,
            charStart: index,
            charEnd: index + segment.length,
        })
    }

    const cleanText = raw
        .replace(/-\s*\n\s*/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    return { text: cleanText, raw, words }
}

function getBlockRanges(doc, rootEl = doc.body) {
    const ranges = []
    let last = null
    const walker = doc.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const name = node.localName?.toLowerCase()
        if (BLOCK_TAGS.has(name)) {
            if (last) {
                last.setEndBefore(node)
                if (last.toString().trim()) ranges.push(last)
            }
            last = doc.createRange()
            last.setStart(node, 0)
        }
    }
    if (!last) {
        last = doc.createRange()
        last.setStart(rootEl.firstChild ?? rootEl, 0)
    }
    last.setEndAfter(rootEl.lastChild ?? rootEl)
    if (last.toString().trim()) ranges.push(last)
    return ranges
}

function splitLongBlock(doc, block, lang, maxChars) {
    if (block.text.length <= maxChars) return [block]
    const sentSeg = new Intl.Segmenter(lang || 'en', { granularity: 'sentence' })
    const sentences = [...sentSeg.segment(block.raw)]
    if (sentences.length <= 1) return [block]

    const chunks = []
    let curStart = sentences[0].index
    let curEnd = curStart
    let curLen = 0

    const flush = (fromIdx, toIdx) => {
        const subWords = block.words.filter(w => w.charStart >= fromIdx && w.charEnd <= toIdx)
        if (!subWords.length) return
        const text = block.raw.slice(fromIdx, toIdx).replace(/-\s*\n\s*/g, '').replace(/\s+/g, ' ').trim()
        if (!text) return
        chunks.push({ text, words: subWords })
    }

    for (const s of sentences) {
        const sLen = s.segment.trim().length
        if (curLen > 0 && curLen + sLen > maxChars) {
            flush(curStart, curEnd)
            curStart = s.index
            curLen = 0
        }
        curEnd = s.index + s.segment.length
        curLen += sLen + 1
    }
    flush(curStart, curEnd)
    return chunks.length ? chunks : [block]
}

function extractParagraphChunks(doc, lang = 'en', startRange = null, rootEl = doc.body) {
    const blockRanges = getBlockRanges(doc, rootEl)
    const rawBlocks = []

    for (const br of blockRanges) {
        if (startRange) {
            try {
                // Skip blocks that end before startRange begins
                if (startRange.compareBoundaryPoints(Range.END_TO_START, br) > 0) continue
            } catch (_) {}
        }
        const extracted = extractWordsFromRange(doc, br, lang)
        if (!extracted.words.length || !extracted.text) continue
        rawBlocks.push({ ...extracted, range: br })
    }
    if (!rawBlocks.length) return []

    // If starting mid-block from startRange, trim to the start of the sentence containing startRange
    if (startRange) {
        const first = rawBlocks[0]
        const hitIdx = first.words.findIndex(w => {
            try {
                return startRange.compareBoundaryPoints(Range.START_TO_START, w.range) <= 0
            } catch (_) {
                return false
            }
        })
        if (hitIdx > 0) {
            const targetChar = first.words[hitIdx].charStart
            const sentSeg = new Intl.Segmenter(lang || 'en', { granularity: 'sentence' })
            let sentStart = targetChar
            for (const s of sentSeg.segment(first.raw)) {
                if (s.index <= targetChar && targetChar < s.index + s.segment.length) {
                    sentStart = s.index
                    break
                }
            }
            const trimmedRaw = first.raw.slice(sentStart)
            const trimmedWords = first.words
                .filter(w => w.charStart >= sentStart)
                .map(w => ({ ...w, charStart: w.charStart - sentStart, charEnd: w.charEnd - sentStart }))
            if (trimmedWords.length) {
                rawBlocks[0] = {
                    text: trimmedRaw.replace(/-\s*\n\s*/g, '').replace(/\s+/g, ' ').trim(),
                    raw: trimmedRaw,
                    words: trimmedWords,
                    range: first.range,
                }
            }
        }
    }

    // First chunk kept short for fast time-to-first-audio on CPU
    const chunks = []
    let isFirst = true
    let accText = ''
    let accWords = []

    const flushAcc = () => {
        if (accText && accWords.length) {
            chunks.push({ text: accText.trim(), words: accWords })
            isFirst = false
        }
        accText = ''
        accWords = []
    }

    for (const blk of rawBlocks) {
        const limit = isFirst ? FIRST_CHUNK_MAX_CHARS : TARGET_MAX_CHARS
        const pieces = splitLongBlock(doc, blk, lang, limit)
        for (const piece of pieces) {
            if (isFirst) {
                chunks.push({ text: piece.text, words: piece.words })
                isFirst = false
                continue
            }
            if (accText && accText.length + piece.text.length + 1 > TARGET_MAX_CHARS) {
                flushAcc()
            }
            accText = accText ? `${accText} ${piece.text}` : piece.text
            accWords.push(...piece.words)
            if (accText.length >= TARGET_MIN_CHARS) flushAcc()
        }
    }
    flushAcc()
    return chunks
}

function wordsRoughlyMatch(tsNorm, srcNorm) {
    if (!tsNorm || !srcNorm) return false
    if (tsNorm === srcNorm) return true
    if (tsNorm.length >= 3 && srcNorm.startsWith(tsNorm)) return true
    if (srcNorm.length >= 3 && tsNorm.startsWith(srcNorm)) return true
    return false
}

export class KokoroTTS {
    #view
    #aiOverlay
    #onStateChange
    #onError
    #onProxyRequest
    #baseUrl = 'http://localhost:8880'
    #voice = 'am_michael'
    #speed = 1.0

    #state = 'stopped' // 'stopped' | 'loading' | 'playing' | 'paused'
    #sessionId = 0
    #reqCounter = 0
    #pendingHealth = new Map()
    #pendingStreams = new Map()
    #abortController = null
    #audioCtx = null
    #sources = new Set()
    #rafId = null

    #nextStartTime = 0
    #timeline = []
    #timelineIdx = 0
    #activeRange = null
    #lastScrollTime = 0

    #chunks = []
    #currentChunkIdx = 0
    #currentDoc = null
    #currentSectionIdx = -1
    #isFetching = false
    #isBuffering = false

    #isAIMode = false
    #currentAIPageKey = ''
    #autoAdvancing = false
    #pendingAIAutoResume = false
    #aiPageWaiter = null

    constructor({ view, aiOverlay = null, onStateChange, onError, onProxyRequest }) {
        this.#view = view
        this.#aiOverlay = aiOverlay
        this.#onStateChange = onStateChange
        this.#onError = onError
        this.#onProxyRequest = onProxyRequest
    }

    onProxyHealth(requestId, ok) {
        const cb = this.#pendingHealth.get(requestId)
        if (cb) {
            this.#pendingHealth.delete(requestId)
            cb(!!ok)
        }
    }

    onProxyChunk(requestId, msg) {
        const entry = this.#pendingStreams.get(requestId)
        if (entry) entry.onChunk(msg)
    }

    onProxyDone(requestId) {
        const entry = this.#pendingStreams.get(requestId)
        if (entry) {
            this.#pendingStreams.delete(requestId)
            entry.resolve()
        }
    }

    onProxyError(requestId, message) {
        const entry = this.#pendingStreams.get(requestId)
        if (entry) {
            this.#pendingStreams.delete(requestId)
            entry.reject(new Error(message || 'TTS stream failed'))
        }
    }

    get state() {
        return this.#state
    }

    setConfig({ baseUrl, voice, speed }) {
        const changed = (voice && voice !== this.#voice)
            || (typeof speed === 'number' && Math.abs(speed - this.#speed) > 0.001)
        if (baseUrl) this.#baseUrl = baseUrl.replace(/\/+$/, '')
        if (voice) this.#voice = voice
        if (typeof speed === 'number') this.#speed = Math.max(0.5, Math.min(2.0, speed))
        if (changed && (this.#state === 'playing' || this.#state === 'loading')) {
            const curRange = this.#activeRange
            if (curRange) this.startFromRange(curRange)
            else this.start()
        }
    }

    #setState(state) {
        if (this.#state === state) return
        this.#state = state
        this.#onStateChange?.(state)
    }

    #checkHealth(signal) {
        if (!this.#onProxyRequest) return Promise.resolve(false)
        const requestId = ++this.#reqCounter
        return new Promise(resolve => {
            if (signal?.aborted) return resolve(false)
            const done = ok => {
                this.#pendingHealth.delete(requestId)
                signal?.removeEventListener('abort', onAbort)
                resolve(ok)
            }
            const onAbort = () => done(false)
            signal?.addEventListener('abort', onAbort, { once: true })
            this.#pendingHealth.set(requestId, done)
            this.#onProxyRequest({ action: 'health', requestId })
        })
    }

    onAIPageLoading() {
        if (this.#autoAdvancing) return
        if (this.#state === 'playing' || this.#state === 'loading') {
            this.#teardown()
            this.#pendingAIAutoResume = true
            this.#setState('loading')
        }
    }

    onAIPageReady(pageKey) {
        if (this.#aiPageWaiter) {
            const waiter = this.#aiPageWaiter
            if (!waiter.prevKey || pageKey !== waiter.prevKey) {
                this.#aiPageWaiter = null
                waiter.resolve(true)
            }
            return
        }
        if (this.#pendingAIAutoResume) {
            this.#pendingAIAutoResume = false
            this.#startSession(document, null, true)
            return
        }
        if ((this.#state === 'playing' || this.#state === 'loading')
            && (!this.#isAIMode || (pageKey && pageKey !== this.#currentAIPageKey))) {
            this.#startSession(document, null, true)
        }
    }

    onAIOverlayHidden() {
        this.#pendingAIAutoResume = false
        if (this.#isAIMode && this.#state !== 'stopped') {
            this.stop()
        }
    }

    async start(startRange = null) {
        if (this.#aiOverlay?.isVisible?.()) {
            if (this.#aiOverlay.isReady()) {
                await this.#startSession(document, startRange, true)
            } else {
                this.#teardown()
                this.#pendingAIAutoResume = true
                this.#setState('loading')
            }
            return
        }
        const doc = this.#view?.renderer?.getContents?.()?.[0]?.doc
        if (!doc) return
        const range = startRange || this.#view?.lastLocation?.range || null
        await this.#startSession(doc, range, false)
    }

    async startFromRange(range) {
        if (!range) return this.start()
        const aiRoot = this.#aiOverlay?.textContainer
        if (aiRoot && this.#aiOverlay.isReady() && aiRoot.contains(range.commonAncestorContainer)) {
            await this.#startSession(document, range, true)
            return
        }
        const doc = range.startContainer?.ownerDocument
            || this.#view?.renderer?.getContents?.()?.[0]?.doc
        if (!doc) return
        await this.#startSession(doc, range, false)
    }

    async speakPlainText(text) {
        const clean = (text || '').replace(/\s+/g, ' ').trim()
        if (!clean) return
        this.#teardown()
        const sessionId = ++this.#sessionId
        this.#abortController = new AbortController()
        const { signal } = this.#abortController
        this.#setState('loading')

        const ok = await this.#checkHealth(signal)
        if (sessionId !== this.#sessionId) return
        if (!ok) {
            this.#setState('stopped')
            this.#onError?.('Start the TTS server')
            return
        }

        this.#chunks = [{ text: clean, words: [] }]
        this.#currentChunkIdx = 0
        this.#currentDoc = null
        this.#pumpLoop(sessionId, signal)
    }

    async resume() {
        if (this.#state === 'paused' && this.#audioCtx) {
            await this.#audioCtx.resume()
            this.#setState('playing')
            this.#startHighlightLoop()
            return
        }
        await this.start()
    }

    async pause() {
        if (this.#state !== 'playing' && this.#state !== 'loading') return
        if (this.#audioCtx && this.#audioCtx.state === 'running') {
            await this.#audioCtx.suspend()
        }
        this.#stopHighlightLoop()
        this.#setState('paused')
    }

    stop() {
        this.#teardown()
        this.#setState('stopped')
    }

    async prev() {
        if (!this.#chunks.length || !this.#currentDoc) return
        const target = Math.max(0, this.#getPlayingChunkIdx() - 1)
        const range = this.#chunks[target]?.words?.[0]?.range
        if (range) await this.#startSession(this.#currentDoc, range, this.#isAIMode)
    }

    async next() {
        if (!this.#chunks.length || !this.#currentDoc) return
        const target = this.#getPlayingChunkIdx() + 1
        if (target < this.#chunks.length) {
            const range = this.#chunks[target]?.words?.[0]?.range
            if (range) {
                await this.#startSession(this.#currentDoc, range, this.#isAIMode)
                return
            }
        }
        if (this.#isAIMode) {
            const moved = await this.#advanceAIPage(this.#sessionId, this.#abortController?.signal)
            if (moved && this.#aiOverlay?.isReady()) {
                await this.#startSession(document, null, true)
            }
            return
        }
        const moved = await this.#advanceSection()
        if (moved) {
            const doc = this.#view?.renderer?.getContents?.()?.[0]?.doc
            if (doc) await this.#startSession(doc, null, false)
        }
    }

    #getPlayingChunkIdx() {
        const entry = this.#timeline[Math.min(this.#timelineIdx, this.#timeline.length - 1)]
        return entry?.chunkIdx ?? this.#currentChunkIdx
    }

    #teardown() {
        this.#sessionId++
        this.#pendingAIAutoResume = false
        this.#autoAdvancing = false
        if (this.#aiPageWaiter) {
            const w = this.#aiPageWaiter
            this.#aiPageWaiter = null
            w.resolve(false)
        }
        this.#abortController?.abort()
        this.#abortController = null
        this.#stopHighlightLoop()
        this.#isFetching = false
        this.#isBuffering = false

        for (const src of this.#sources) {
            try { src.stop() } catch (_) {}
            try { src.disconnect() } catch (_) {}
        }
        this.#sources.clear()

        if (this.#audioCtx) {
            try { this.#audioCtx.close() } catch (_) {}
            this.#audioCtx = null
        }

        this.#clearHighlight()
        this.#timeline = []
        this.#timelineIdx = 0
        this.#activeRange = null
        this.#nextStartTime = 0
    }

    async #startSession(doc, startRange, isAI = false) {
        this.#teardown()
        const sessionId = ++this.#sessionId
        this.#abortController = new AbortController()
        const { signal } = this.#abortController
        this.#setState('loading')

        const ok = await this.#checkHealth(signal)
        if (sessionId !== this.#sessionId) return
        if (!ok) {
            this.#setState('stopped')
            this.#onError?.('Start the TTS server')
            return
        }

        const lang = this.#view?.language?.canonical || 'en'
        const rootEl = isAI ? this.#aiOverlay?.textContainer : doc.body
        if (!rootEl) {
            this.#setState('stopped')
            return
        }
        const chunks = extractParagraphChunks(doc, lang, startRange, rootEl)
        if (!chunks.length) {
            this.#setState('stopped')
            return
        }

        this.#isAIMode = isAI
        this.#currentAIPageKey = isAI ? (this.#aiOverlay?.pageKey || '') : ''
        this.#currentDoc = doc
        this.#currentSectionIdx = this.#view?.lastLocation?.section?.current ?? -1
        this.#chunks = chunks
        this.#currentChunkIdx = 0
        this.#pumpLoop(sessionId, signal)
    }

    async #pumpLoop(sessionId, signal) {
        const ctx = new AudioContext({ sampleRate: SAMPLE_RATE })
        this.#audioCtx = ctx
        await ctx.suspend()
        if (sessionId !== this.#sessionId) return

        this.#isBuffering = true
        this.#nextStartTime = 0
        let totalChunksReceived = 0
        let totalAudioReceived = 0
        let startedPlayback = false

        const maybeStartPlayback = async (force = false) => {
            if (startedPlayback || sessionId !== this.#sessionId) return
            if (force || totalChunksReceived >= STARTUP_MIN_CHUNKS || totalAudioReceived >= STARTUP_MIN_SEC) {
                startedPlayback = true
                this.#isBuffering = false
                if (this.#state !== 'paused') {
                    await ctx.resume()
                    this.#setState('playing')
                    this.#startHighlightLoop()
                }
            }
        }

        try {
            while (sessionId === this.#sessionId && !signal.aborted) {
                // Keep sequential prefetch bounded so reading tens of pages stays low-memory
                while (startedPlayback && sessionId === this.#sessionId && !signal.aborted) {
                    const ahead = this.#nextStartTime - ctx.currentTime
                    if (ahead < RESUME_FETCH_AHEAD_SEC || ahead < MAX_AHEAD_SEC) {
                        if (ahead < MAX_AHEAD_SEC) break
                    }
                    await sleep(400, signal)
                }
                if (sessionId !== this.#sessionId || signal.aborted) break

                if (this.#currentChunkIdx >= this.#chunks.length) {
                    // Wait until scheduled audio finishes playing before advancing
                    while (sessionId === this.#sessionId && !signal.aborted) {
                        const remaining = this.#nextStartTime - ctx.currentTime
                        if (remaining <= 0.15) break
                        await sleep(Math.min(400, remaining * 1000), signal)
                    }
                    if (sessionId !== this.#sessionId || signal.aborted) break

                    this.#isBuffering = true
                    this.#onStateChange?.('loading')

                    if (this.#isAIMode) {
                        let nextChunks = []
                        const lang = this.#view?.language?.canonical || 'en'
                        for (let tries = 0; tries < 3; tries++) {
                            const moved = await this.#advanceAIPage(sessionId, signal)
                            if (!moved || sessionId !== this.#sessionId || signal.aborted) break
                            const rootEl = this.#aiOverlay?.textContainer
                            if (rootEl && this.#aiOverlay.isReady()) {
                                nextChunks = extractParagraphChunks(document, lang, null, rootEl)
                                this.#currentAIPageKey = this.#aiOverlay.pageKey || ''
                                if (nextChunks.length) break
                            }
                        }
                        if (!nextChunks.length || sessionId !== this.#sessionId || signal.aborted) {
                            this.#setState('stopped')
                            this.#clearHighlight()
                            break
                        }
                        this.#currentDoc = document
                        this.#chunks = nextChunks
                        this.#currentChunkIdx = 0
                        this.#timeline = []
                        this.#timelineIdx = 0
                    } else {
                        const moved = await this.#advanceSection()
                        if (!moved || sessionId !== this.#sessionId || signal.aborted) {
                            this.#setState('stopped')
                            this.#clearHighlight()
                            break
                        }
                        const nextDoc = this.#view?.renderer?.getContents?.()?.[0]?.doc
                        const lang = this.#view?.language?.canonical || 'en'
                        const nextChunks = nextDoc ? extractParagraphChunks(nextDoc, lang, null, nextDoc.body) : []
                        if (!nextChunks.length) {
                            this.#setState('stopped')
                            this.#clearHighlight()
                            break
                        }
                        this.#currentDoc = nextDoc
                        this.#chunks = nextChunks
                        this.#currentChunkIdx = 0
                        // Trim old timeline entries from previous chapter
                        this.#timeline = []
                        this.#timelineIdx = 0
                    }
                }

                const chunkIdx = this.#currentChunkIdx++
                const chunk = this.#chunks[chunkIdx]
                this.#isFetching = true

                await this.#streamParagraph(ctx, chunk, chunkIdx, sessionId, signal, async dur => {
                    totalChunksReceived++
                    totalAudioReceived += dur
                    await maybeStartPlayback(false)
                    // Refill after underrun
                    if (startedPlayback && this.#isBuffering && this.#state === 'playing') {
                        const ahead = this.#nextStartTime - ctx.currentTime
                        if (ahead >= UNDERRUN_REFILL_SEC) {
                            this.#isBuffering = false
                            if (ctx.state === 'suspended') await ctx.resume()
                            if (this.#state === 'playing') this.#onStateChange?.('playing')
                        }
                    }
                })

                this.#isFetching = false
                if (sessionId !== this.#sessionId || signal.aborted) break

                await maybeStartPlayback(true)
                if (startedPlayback && this.#isBuffering && this.#state === 'playing') {
                    this.#isBuffering = false
                    if (ctx.state === 'suspended') await ctx.resume()
                    if (this.#state === 'playing') this.#onStateChange?.('playing')
                }
                this.#nextStartTime += PARAGRAPH_GAP_SEC
            }
        } catch (e) {
            if (signal.aborted || sessionId !== this.#sessionId) return
            console.error('KokoroTTS error:', e)
            this.#teardown()
            this.#setState('stopped')
            this.#onError?.('Start the TTS server')
        }
    }

    #streamParagraph(ctx, chunk, chunkIdx, sessionId, signal, onAudioChunk) {
        const requestId = ++this.#reqCounter
        let baseTime = null
        const alignState = { wordIdx: 0, tsCount: 0, lastEntry: null }

        return new Promise((resolve, reject) => {
            if (signal?.aborted || sessionId !== this.#sessionId) return resolve()

            const onAbort = () => {
                this.#pendingStreams.delete(requestId)
                this.#onProxyRequest?.({ action: 'cancel', requestId })
                resolve()
            }
            signal?.addEventListener('abort', onAbort, { once: true })

            const finish = (fn, arg) => {
                signal?.removeEventListener('abort', onAbort)
                fn(arg)
            }

            this.#pendingStreams.set(requestId, {
                resolve: () => finish(resolve),
                reject: err => finish(reject, err),
                onChunk: msg => {
                    if (sessionId !== this.#sessionId || signal?.aborted || !msg?.audio) return
                    const rawBin = atob(msg.audio)
                    const bytes = new Uint8Array(rawBin.length)
                    for (let i = 0; i < rawBin.length; i++) bytes[i] = rawBin.charCodeAt(i)
                    const pcm = new Int16Array(bytes.buffer, 0, bytes.length >> 1)
                    if (!pcm.length) return

                    const f32 = new Float32Array(pcm.length)
                    for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 32768

                    const ab = ctx.createBuffer(1, f32.length, SAMPLE_RATE)
                    ab.copyToChannel(f32, 0)

                    if (baseTime === null) {
                        baseTime = Math.max(this.#nextStartTime, ctx.currentTime + 0.05)
                        this.#nextStartTime = baseTime
                    }

                    const src = ctx.createBufferSource()
                    src.buffer = ab
                    src.connect(ctx.destination)
                    this.#sources.add(src)
                    src.onended = () => this.#sources.delete(src)
                    src.start(this.#nextStartTime)
                    this.#nextStartTime += ab.duration

                    if (Array.isArray(msg.timestamps) && chunk.words.length) {
                        this.#alignTimestamps(msg.timestamps, chunk.words, baseTime, chunkIdx, alignState)
                    }

                    onAudioChunk(ab.duration)
                },
            })

            this.#onProxyRequest({
                action: 'stream',
                requestId,
                input: chunk.text,
                voice: this.#voice,
                speed: this.#speed,
            })
        })
    }

    #alignTimestamps(timestamps, srcWords, baseTime, chunkIdx, state) {
        const totalSrc = srcWords.length
        for (const ts of timestamps) {
            if (!ts || typeof ts.start_time !== 'number' || typeof ts.end_time !== 'number') continue
            if (isPunctuationOnly(ts.word)) continue

            const tsNorm = normalizeWord(ts.word)
            const absStart = baseTime + ts.start_time
            const absEnd = baseTime + ts.end_time
            state.tsCount++

            // Look ahead up to 3 source words for a match (never move backward)
            let matchedIdx = -1
            const maxLook = Math.min(totalSrc, state.wordIdx + 4)
            for (let k = state.wordIdx; k < maxLook; k++) {
                if (wordsRoughlyMatch(tsNorm, srcWords[k].norm)) {
                    matchedIdx = k
                    break
                }
            }

            if (matchedIdx >= 0) {
                const entry = {
                    range: srcWords[matchedIdx].range,
                    startTime: absStart,
                    endTime: absEnd,
                    chunkIdx,
                }
                this.#timeline.push(entry)
                state.lastEntry = entry
                state.wordIdx = matchedIdx + 1
            } else if (state.lastEntry) {
                // Normalized expansion (e.g. "1863" -> "eighteen sixty three"):
                // extend current source word's endTime
                state.lastEntry.endTime = Math.max(state.lastEntry.endTime, absEnd)
            } else if (state.wordIdx < totalSrc) {
                const entry = {
                    range: srcWords[state.wordIdx].range,
                    startTime: absStart,
                    endTime: absEnd,
                    chunkIdx,
                }
                this.#timeline.push(entry)
                state.lastEntry = entry
                state.wordIdx++
            }
        }
    }

    #startHighlightLoop() {
        this.#stopHighlightLoop()
        const tick = () => {
            if (this.#state !== 'playing' || !this.#audioCtx) return
            const now = this.#audioCtx.currentTime

            // Underrun protection: suspend instead of playing silence & desyncing
            if (this.#isFetching && !this.#isBuffering && this.#nextStartTime - now < UNDERRUN_LOW_SEC) {
                this.#isBuffering = true
                this.#onStateChange?.('loading')
                this.#audioCtx.suspend().catch(() => {})
            }

            // Advance moving pointer (never rescan from 0)
            while (this.#timelineIdx < this.#timeline.length - 1
                && this.#timeline[this.#timelineIdx].endTime <= now) {
                this.#timelineIdx++
            }

            const cur = this.#timeline[this.#timelineIdx]
            if (cur && cur.startTime <= now && now < cur.endTime + 0.15) {
                if (cur.range !== this.#activeRange) {
                    this.#activeRange = cur.range
                    this.#highlightRange(cur.range)
                }
            }

            this.#rafId = requestAnimationFrame(tick)
        }
        this.#rafId = requestAnimationFrame(tick)
    }

    #stopHighlightLoop() {
        if (this.#rafId != null) {
            cancelAnimationFrame(this.#rafId)
            this.#rafId = null
        }
    }

    #highlightRange(range) {
        try {
            const doc = range.startContainer?.ownerDocument
            if (!doc) return

            if (this.#isAIMode) {
                this.#aiOverlay?.scrollToRange(range)
                const sel = doc.defaultView?.getSelection?.()
                if (sel) {
                    sel.removeAllRanges()
                    sel.addRange(range)
                }
                return
            }

            const isBookDoc = doc === this.#view?.renderer?.getContents?.()?.[0]?.doc

            if (isBookDoc) {
                const rects = range.getClientRects()
                const rect = Array.from(rects).find(r => r.width > 0 && r.height > 0) || rects[0]
                const renderer = this.#view.renderer
                let offPage = false
                if (rect && renderer) {
                    if (renderer.scrolled) {
                        offPage = rect.top < renderer.start || rect.bottom > renderer.end
                    } else {
                        const size = renderer.size || window.innerWidth
                        const visibleStart = renderer.start - size
                        const visibleEnd = renderer.end - size
                        offPage = rect.left < visibleStart || rect.right > visibleEnd
                    }
                }
                const nowMs = performance.now()
                if (offPage && nowMs - this.#lastScrollTime > 250) {
                    this.#lastScrollTime = nowMs
                    renderer.scrollToAnchor(range, true)
                    return
                }
            }

            const sel = doc.defaultView?.getSelection?.()
            if (sel) {
                sel.removeAllRanges()
                sel.addRange(range)
            }
        } catch (_) {}
    }

    #clearHighlight() {
        try {
            const doc = this.#currentDoc || this.#view?.renderer?.getContents?.()?.[0]?.doc
            doc?.defaultView?.getSelection?.()?.removeAllRanges?.()
        } catch (_) {}
    }

    async #advanceAIPage(sessionId, signal) {
        if (!this.#view?.next || !this.#aiOverlay?.isVisible?.()) return false
        const prevKey = this.#currentAIPageKey || this.#aiOverlay.pageKey || ''
        this.#autoAdvancing = true
        try {
            const waitPromise = new Promise(resolve => {
                let timer = setTimeout(() => {
                    if (this.#aiPageWaiter?.resolve === finish) this.#aiPageWaiter = null
                    resolve(false)
                }, 30000)
                const finish = ok => {
                    clearTimeout(timer)
                    signal?.removeEventListener('abort', onAbort)
                    resolve(ok)
                }
                const onAbort = () => {
                    if (this.#aiPageWaiter?.resolve === finish) this.#aiPageWaiter = null
                    finish(false)
                }
                if (signal?.aborted) return finish(false)
                signal?.addEventListener('abort', onAbort, { once: true })
                this.#aiPageWaiter = { prevKey, resolve: finish }
            })

            await this.#view.next()
            const ready = await waitPromise
            return ready && sessionId === this.#sessionId && !signal?.aborted
        } catch (_) {
            return false
        } finally {
            this.#autoAdvancing = false
        }
    }

    async #advanceSection() {
        try {
            const renderer = this.#view?.renderer
            if (!renderer?.nextSection) return false
            const before = this.#view?.lastLocation?.section?.current
            await renderer.nextSection()
            const after = this.#view?.lastLocation?.section?.current
            return after !== before
        } catch (_) {
            return false
        }
    }
}
