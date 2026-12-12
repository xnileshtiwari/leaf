/**
 * Builds system and user prompts for AI page simplification and contextual term definition.
 * Keeps LaTeX and image-tag formatting rules hardcoded internally while exposing clean reading instructions.
 */

export const DEFAULT_SYSTEM_PROMPT = [
    'You are an expert reading assistant helping a reader understand a book in clear, natural, simple English.',
    'Rewrite the current page while strictly preserving:',
    '1. Exact narrative meaning, emotional tone, and factual accuracy.',
    '2. All character names, relationships, plot points, and dialogue nuances.',
    '3. Paragraph structure and natural reading flow.',
].join('\n')

export const DEFAULT_LEVEL_PROMPTS = {
    easy: [
        'Explanation Level: Easy (Light Polish).',
        'Keep the author’s voice, sentence rhythm, and approximate page length intact.',
        'Smooth out archaic phrasing, overly dense clauses, or obscure vocabulary into natural everyday English.',
        'Do not over-explain straightforward ideas; only clarify what would genuinely trip up a modern reader.',
    ].join('\n'),
    medium: [
        'Explanation Level: Medium (Clear & Accessible).',
        'Rewrite the page into clear, natural, modern English that flows effortlessly.',
        'Unpack dense sentences, figurative language, and unfamiliar terms inline so the reader never has to stop and look things up.',
        'Stay focused on the page’s ideas and keep a comfortable, readable length without unnecessary padding.',
    ].join('\n'),
    maximum: [
        'Explanation Level: Maximum (Deep Tutor).',
        'Explain every technical term, specialized concept, historical or philosophical reference, and implicit logical step in plain, intuitive English.',
        'Use brief analogies, concrete examples, or parenthetical clarifications whenever they help an idea click immediately.',
        'You have complete freedom on length — do NOT compress or force your output to match the original page length; take as much space as needed so a complete newcomer fully understands every concept on the page.',
    ].join('\n'),
}

const HARDCODED_FORMAT_RULES = [
    'Mathematical expressions & LaTeX: if the page contains equations, formulas, symbols, or LaTeX, preserve them accurately. Always wrap inline math in single dollar signs ($...$) and standalone display equations on their own paragraph in double dollar signs ($$...$$). Use standard LaTeX commands (\\frac, \\sqrt, \\sum, \\int, \\mid, Greek letters, subscripts, superscripts). Never wrap ordinary currency like $5 in math delimiters, and never use markdown code fences around LaTeX.',
    'Do not summarize away content, do not skip sections, and do not add any preamble, labels, or commentary. Return ONLY the rewritten page content.',
].join('\n')

export function buildSimplificationPrompts({
    title,
    author,
    chapterTitle,
    currentText,
    prevText,
    nextText,
    betterSimplification,
    simplificationLevel = 'medium',
    customSystemPrompt = '',
    customLevelPrompts = {},
    images = [],
}) {
    const basePrompt = customSystemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT
    const levelKey = DEFAULT_LEVEL_PROMPTS[simplificationLevel] ? simplificationLevel : 'medium'
    const levelRule = customLevelPrompts?.[levelKey]?.trim() || DEFAULT_LEVEL_PROMPTS[levelKey]
    const rules = [basePrompt, levelRule, HARDCODED_FORMAT_RULES]

    if (images.length > 0) {
        const tags = images.map(img => img.tag).join(', ')
        rules.push(
            `Images: this page includes images (${tags}), which are attached in order for your visual understanding. You MUST keep every image tag (${tags}) on its own separate line at the exact appropriate place in your simplified response where that image belongs. Do not rename, alter, or omit any image tag.`
        )
    }

    rules.push(
        `Book Title: "${title}"`,
        `Author: "${author}"`,
        `Current Chapter: "${chapterTitle}"`,
    )

    const systemPrompt = rules.join('\n')

    const userPrompt = betterSimplification
        ? [
            'Surrounding context from the book (reference only, do NOT include in your output):',
            '',
            '[PREVIOUS PAGE CONTEXT]:',
            prevText ? prevText.trim() : '(Beginning of section)',
            '',
            '[NEXT PAGE CONTEXT]:',
            nextText ? nextText.trim() : '(End of section)',
            '',
            '[CURRENT PAGE TO SIMPLIFY]:',
            currentText ? currentText.trim() : '',
        ].join('\n')
        : [
            'Simplify the following page into clear, natural English:',
            currentText ? currentText.trim() : '',
        ].join('\n')

    return { systemPrompt, userPrompt }
}

export const DEFAULT_DEFINE_PROMPT = [
    'You are a concise, context-aware reading companion.',
    'Explain or define the selected word, phrase, character, or concept specifically in the context of this book and passage.',
    'If it is a character, place, or recurring concept from the book, remind the reader who/what it is without spoiling later plot events.',
    'Keep the answer clear, direct, and brief (2–4 sentences). Plain text only, no markdown headings or preamble.',
].join('\n')

export function buildDefinePrompts({
    term,
    title,
    author,
    edition = '',
    chapterTitle = '',
    prevParagraph = '',
    currentParagraph = '',
    nextParagraph = '',
    customDefinePrompt = '',
}) {
    const meta = [
        `Book Title: "${title}"`,
        `Author: "${author}"`,
    ]
    if (edition) meta.push(`Edition / Publication: "${edition}"`)
    if (chapterTitle) meta.push(`Chapter: "${chapterTitle}"`)

    const basePrompt = customDefinePrompt?.trim() || DEFAULT_DEFINE_PROMPT
    const systemPrompt = [basePrompt, ...meta].join('\n')

    const userPrompt = [
        `Selected text to define: "${term.trim()}"`,
        '',
        '[PREVIOUS PARAGRAPH]:',
        prevParagraph || '(None)',
        '',
        '[CURRENT PARAGRAPH]:',
        currentParagraph || '(None)',
        '',
        '[NEXT PARAGRAPH]:',
        nextParagraph || '(None)',
    ].join('\n')

    return { systemPrompt, userPrompt }
}
