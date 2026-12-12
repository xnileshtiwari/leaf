/**
 * GJS proxy for lazy PDF page OCR via the MiniCPM-OCR SDK (PP-DocLayoutV4 on CPU)
 * backed by local Ollama (openbmb/minicpm-ocr1.0).
 * Streams recognized blocks live, embeds cropped figures as data URIs,
 * persists completed pages to disk cache, and lazily prefetches 2 pages ahead.
 */

import GLib from 'gi://GLib'
import Gio from 'gi://Gio'

const OLLAMA_URL = 'http://127.0.0.1:11434'
const OCR_MODEL = 'openbmb/minicpm-ocr1.0'
const RENDER_DPI = 150
const PREFETCH_AHEAD = 2

const SKIP_PREVIEW_LABELS = new Set(['header', 'footer', 'number', 'aside_text'])

const computePdfHash = path => {
    try {
        const file = Gio.File.new_for_path(path)
        const info = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null)
        const size = info.get_size()
        const stream = file.read(null)
        const bytes = stream.read_bytes(Math.min(size, 1024 * 1024), null)
        stream.close(null)
        const checksum = new GLib.Checksum(GLib.ChecksumType.MD5)
        checksum.update(bytes.get_data())
        checksum.update(new TextEncoder().encode(`:${size}`))
        return checksum.get_string()
    } catch (_) {
        const checksum = new GLib.Checksum(GLib.ChecksumType.MD5)
        checksum.update(new TextEncoder().encode(path || 'unknown'))
        return checksum.get_string()
    }
}

const getSdkBinary = () => GLib.build_filenamev([
    GLib.get_user_data_dir(),
    pkg.name,
    'minicpm-ocr-venv',
    'bin',
    'minicpmvocr',
])

const getAssetsDir = () => GLib.build_filenamev([
    GLib.get_user_cache_dir(),
    pkg.name,
    'minicpm-ocr-assets',
])

const removeDirRecursive = dirPath => {
    try {
        const proc = Gio.Subprocess.new(['rm', '-rf', dirPath], Gio.SubprocessFlags.NONE)
        proc.wait_async(null, () => {})
    } catch (_) {}
}

const inlineLocalImages = (markdown, outputMdPath) => {
    if (!markdown || !outputMdPath) return markdown
    const baseDir = GLib.path_get_dirname(outputMdPath)
    const toDataUri = relPath => {
        const clean = relPath.replace(/^\.\//, '')
        const abs = GLib.path_is_absolute(clean) ? clean : GLib.build_filenamev([baseDir, clean])
        if (!GLib.file_test(abs, GLib.FileTest.EXISTS)) return null
        try {
            const [ok, bytes] = GLib.file_get_contents(abs)
            if (!ok || !bytes?.length) return null
            const ext = clean.split('.').pop()?.toLowerCase()
            const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
                : ext === 'webp' ? 'image/webp'
                : 'image/png'
            return `data:${mime};base64,${GLib.base64_encode(bytes)}`
        } catch (_) {
            return null
        }
    }

    let result = markdown.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, src) => {
        if (/^(?:data:|https?:|foliate:)/i.test(src)) return m
        const dataUri = toDataUri(src)
        return dataUri ? `![${alt}](${dataUri})` : m
    })
    result = result.replace(/(<img\b[^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi, (m, pre, src, post) => {
        if (/^(?:data:|https?:|foliate:)/i.test(src)) return m
        const dataUri = toDataUri(src)
        return dataUri ? `${pre}${dataUri}${post}` : m
    })
    return result
}

const formatPreviewBlock = block => {
    const content = (block.content || '').trim()
    if (!content) return ''
    const label = block.label || ''
    if (SKIP_PREVIEW_LABELS.has(label)) return ''
    if (label === 'doc_title') return `# ${content}`
    if (label === 'paragraph_title') return `### ${content}`
    if (label === 'figure_title' || label === 'table_title') return `*${content}*`
    return content
}

export class PdfOcrProxy {
    #pdfPath = null
    #cacheDir = null
    #activeJob = null
    #currentPageNum = 0
    #totalPages = 0

    setPdfPath(path) {
        this.cancelAll()
        this.#pdfPath = path || null
        this.#currentPageNum = 0
        this.#totalPages = 0
        if (!path || !path.toLowerCase().endsWith('.pdf')) {
            this.#cacheDir = null
            return
        }
        const hash = computePdfHash(path)
        this.#cacheDir = GLib.build_filenamev([
            GLib.get_user_cache_dir(),
            pkg.name,
            'pdf-ocr-v2',
            hash,
        ])
        GLib.mkdir_with_parents(this.#cacheDir, 0o755)
    }

    #cachePath(pageNum) {
        if (!this.#cacheDir) return null
        return GLib.build_filenamev([this.#cacheDir, `page-${pageNum}.md`])
    }

    getCached(pageNum) {
        const p = this.#cachePath(pageNum)
        if (!p || !GLib.file_test(p, GLib.FileTest.EXISTS)) return null
        try {
            const [ok, bytes] = GLib.file_get_contents(p)
            if (!ok) return null
            return new TextDecoder().decode(bytes)
        } catch (_) {
            return null
        }
    }

    #saveCache(pageNum, text) {
        const p = this.#cachePath(pageNum)
        if (!p || !text) return
        try {
            GLib.mkdir_with_parents(this.#cacheDir, 0o755)
            GLib.file_set_contents(p, new TextEncoder().encode(text))
        } catch (e) {
            console.warn('Failed to write PDF OCR cache:', e)
        }
    }

    cancelAll() {
        if (this.#activeJob) {
            const job = this.#activeJob
            this.#activeJob = null
            job.cancellable.cancel()
            try { job.proc?.force_exit() } catch (_) {}
            this.#cleanupJob(job)
        }
    }

    #cleanupJob(job) {
        if (job.imgPath) {
            try { GLib.unlink(job.imgPath) } catch (_) {}
            job.imgPath = null
        }
        if (job.runRoot) {
            removeDirRecursive(job.runRoot)
            job.runRoot = null
        }
    }

    startPage(pageNum, totalPages, callbacks) {
        this.#currentPageNum = pageNum
        this.#totalPages = totalPages
        const cached = this.getCached(pageNum)
        if (cached !== null) {
            callbacks.onDone?.(cached)
            this.#prefetchNextAhead()
            return
        }

        // If this exact page is already running (e.g. from prefetch), promote it to foreground
        if (this.#activeJob && this.#activeJob.pageNum === pageNum) {
            const job = this.#activeJob
            job.isForeground = true
            job.totalPages = totalPages
            job.callbacks = callbacks
            if (job.buffer) callbacks.onChunk?.(job.buffer)
            return
        }

        // Otherwise cancel any background or stale job and start this page immediately
        this.cancelAll()
        this.#runJob(pageNum, totalPages, true, callbacks)
    }

    prefetchFrom(currentPageNum, totalPages) {
        this.#currentPageNum = currentPageNum
        this.#totalPages = totalPages
        this.#prefetchNextAhead()
    }

    #prefetchNextAhead() {
        if (!this.#pdfPath || !this.#totalPages || this.#activeJob) return
        for (let offset = 1; offset <= PREFETCH_AHEAD; offset++) {
            const target = this.#currentPageNum + offset
            if (target < 1 || target > this.#totalPages) break
            if (this.getCached(target) !== null) continue
            this.#runJob(target, this.#totalPages, false, null)
            return
        }
    }

    #runJob(pageNum, totalPages, isForeground, callbacks) {
        if (!this.#pdfPath) {
            callbacks?.onError?.('PDF file path not available')
            return
        }

        const sdkBin = getSdkBinary()
        if (!GLib.file_test(sdkBin, GLib.FileTest.IS_EXECUTABLE)) {
            callbacks?.onError?.('MiniCPM-OCR SDK not installed')
            return
        }

        const cancellable = new Gio.Cancellable()
        const job = {
            pageNum,
            totalPages,
            isForeground,
            callbacks,
            cancellable,
            buffer: '',
            finalMarkdown: null,
            proc: null,
            imgPath: null,
            runRoot: null,
        }
        this.#activeJob = job

        this.#renderPageToJpeg(pageNum, cancellable)
            .then(imgPath => {
                if (cancellable.is_cancelled() || this.#activeJob !== job) {
                    try { GLib.unlink(imgPath) } catch (_) {}
                    return
                }
                job.imgPath = imgPath
                this.#streamSdk(job, sdkBin, imgPath)
            })
            .catch(e => {
                if (this.#activeJob === job) this.#activeJob = null
                this.#cleanupJob(job)
                if (!cancellable.is_cancelled() && job.isForeground) {
                    job.callbacks?.onError?.(e?.message || 'Failed to render PDF page')
                }
            })
    }

    #renderPageToJpeg(pageNum, cancellable) {
        return new Promise((resolve, reject) => {
            const tmpDir = GLib.get_tmp_dir()
            const prefix = GLib.build_filenamev([
                tmpDir,
                `foliate-pdf-${GLib.get_monotonic_time()}-p${pageNum}`,
            ])
            const outPath = `${prefix}.jpg`

            let proc
            try {
                proc = Gio.Subprocess.new(
                    [
                        'pdftoppm',
                        '-jpeg',
                        '-r', String(RENDER_DPI),
                        '-f', String(pageNum),
                        '-l', String(pageNum),
                        '-singlefile',
                        this.#pdfPath,
                        prefix,
                    ],
                    Gio.SubprocessFlags.STDERR_PIPE,
                )
            } catch (e) {
                reject(new Error(`pdftoppm failed to launch: ${e.message}`))
                return
            }

            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                try {
                    const [, , stderr] = p.communicate_utf8_finish(res)
                    if (cancellable.is_cancelled()) {
                        try { GLib.unlink(outPath) } catch (_) {}
                        reject(new Error('Cancelled'))
                        return
                    }
                    if (!p.get_successful()) {
                        try { GLib.unlink(outPath) } catch (_) {}
                        reject(new Error(stderr?.trim() || 'pdftoppm exited with error'))
                        return
                    }
                    if (!GLib.file_test(outPath, GLib.FileTest.EXISTS)) {
                        reject(new Error('Rendered PDF page image is missing'))
                        return
                    }
                    resolve(outPath)
                } catch (e) {
                    try { GLib.unlink(outPath) } catch (_) {}
                    reject(e)
                }
            })
        })
    }

    #streamSdk(job, sdkBin, imgPath) {
        const { cancellable } = job
        const assetsDir = getAssetsDir()
        const runRoot = GLib.build_filenamev([
            GLib.get_tmp_dir(),
            `foliate-minicpm-run-${GLib.get_monotonic_time()}-p${job.pageNum}`,
        ])
        GLib.mkdir_with_parents(assetsDir, 0o755)
        GLib.mkdir_with_parents(runRoot, 0o755)
        job.runRoot = runRoot

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
        })
        launcher.setenv('OCR_ASSETS_DIR', assetsDir, true)
        launcher.setenv('OCR_RUN_ROOT', runRoot, true)
        launcher.setenv('PYTHONUNBUFFERED', '1', true)

        let proc
        try {
            proc = launcher.spawnv([
                sdkBin,
                'parse',
                imgPath,
                '--backend', 'ollama',
                '--server-url', OLLAMA_URL,
                '--model', OCR_MODEL,
                '--device', 'cpu',
                '--workers', '1',
                '--set', 'upright.enabled=false',
                '--stream-ordered',
                '--stream-detail', 'block',
            ])
        } catch (e) {
            if (this.#activeJob === job) this.#activeJob = null
            this.#cleanupJob(job)
            if (job.isForeground) job.callbacks?.onError?.(e?.message || 'Failed to launch MiniCPM-OCR')
            return
        }

        job.proc = proc
        const stdout = proc.get_stdout_pipe()
        const dataStream = new Gio.DataInputStream({
            base_stream: stdout,
            buffer_size: 65536,
        })

        const finishJob = () => {
            if (this.#activeJob === job) this.#activeJob = null
            try { dataStream.close(null) } catch (_) {}
            const finalText = (job.finalMarkdown ?? job.buffer).trim()
            this.#cleanupJob(job)
            if (finalText) this.#saveCache(job.pageNum, finalText)
            if (job.isForeground) {
                if (finalText) job.callbacks?.onDone?.(finalText)
                else job.callbacks?.onError?.('MiniCPM-OCR returned no content (is Ollama running?)')
            }
            this.#prefetchNextAhead()
        }

        const readNext = () => {
            if (cancellable.is_cancelled() || this.#activeJob !== job) {
                try { dataStream.close(null) } catch (_) {}
                this.#cleanupJob(job)
                return
            }
            dataStream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (ds, lineRes) => {
                let line
                try {
                    [line] = ds.read_line_finish_utf8(lineRes)
                } catch (e) {
                    if (this.#activeJob === job) this.#activeJob = null
                    try { ds.close(null) } catch (_) {}
                    this.#cleanupJob(job)
                    if (!cancellable.is_cancelled() && job.isForeground) {
                        job.callbacks?.onError?.(e?.message || 'PDF OCR stream error')
                    }
                    return
                }

                if (line === null) {
                    if (!cancellable.is_cancelled()) finishJob()
                    return
                }

                const trimmed = line.trim()
                if (trimmed.startsWith('{')) {
                    try {
                        const parsed = JSON.parse(trimmed)
                        if (parsed.event === 'block') {
                            const chunk = formatPreviewBlock(parsed)
                            if (chunk) {
                                const piece = job.buffer ? `\n\n${chunk}` : chunk
                                job.buffer += piece
                                if (job.isForeground) job.callbacks?.onChunk?.(piece)
                            }
                        } else if (parsed.event === 'page') {
                            if (parsed.status === 'failed' && parsed.error) {
                                if (this.#activeJob === job) this.#activeJob = null
                                try { ds.close(null) } catch (_) {}
                                this.#cleanupJob(job)
                                if (job.isForeground) job.callbacks?.onError?.(parsed.error)
                                return
                            }
                            if (typeof parsed.markdown === 'string') {
                                job.finalMarkdown = inlineLocalImages(parsed.markdown, parsed.output_md)
                            }
                        }
                    } catch (_) {}
                }

                readNext()
            })
        }

        readNext()
    }
}
