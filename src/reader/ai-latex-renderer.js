export function tokenizeMathText(text) {
    const tokens = []
    let i = 0
    let buf = ''
    const flush = () => { if (buf) { tokens.push({ type: 'text', value: buf }); buf = '' } }

    while (i < text.length) {
        if (text[i] === '\\' && text[i + 1] === '$') {
            buf += '$'; i += 2; continue
        }
        if (text.startsWith('$$', i)) {
            const end = text.indexOf('$$', i + 2)
            if (end !== -1) {
                flush()
                tokens.push({ type: 'display', value: text.slice(i + 2, end) })
                i = end + 2
                continue
            }
        }
        if (text.startsWith('\\[', i)) {
            const end = text.indexOf('\\]', i + 2)
            if (end !== -1) {
                flush()
                tokens.push({ type: 'display', value: text.slice(i + 2, end) })
                i = end + 2
                continue
            }
        }
        if (text.startsWith('\\(', i)) {
            const end = text.indexOf('\\)', i + 2)
            if (end !== -1) {
                flush()
                tokens.push({ type: 'inline', value: text.slice(i + 2, end) })
                i = end + 2
                continue
            }
        }
        if (text[i] === '$' && text[i + 1] !== '$' && !/\s/.test(text[i + 1] ?? '')) {
            let end = i + 1
            let found = -1
            while (end < text.length) {
                if (text[end] === '\\') { end += 2; continue }
                if (text[end] === '\n') break
                if (text[end] === '$') {
                    const prev = text[end - 1]
                    const next = text[end + 1] ?? ''
                    if (!/\s/.test(prev) && !/[0-9]/.test(next)) found = end
                    break
                }
                end++
            }
            if (found > i + 1) {
                flush()
                tokens.push({ type: 'inline', value: text.slice(i + 1, found) })
                i = found + 1
                continue
            }
        }
        buf += text[i++]
    }
    flush()
    return tokens
}

export function appendFormattedText(container, text, doc = document) {
    const katex = globalThis.katex
    for (const token of tokenizeMathText(text)) {
        if (token.type === 'text') {
            container.appendChild(doc.createTextNode(token.value))
            continue
        }
        if (katex?.render) {
            const span = doc.createElement('span')
            try {
                katex.render(token.value.trim(), span, {
                    displayMode: token.type === 'display',
                    throwOnError: false,
                    strict: false,
                    output: 'html',
                })
                container.appendChild(span)
                continue
            } catch (_) {}
        }
        container.appendChild(doc.createTextNode(token.value))
    }
}
