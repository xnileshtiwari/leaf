/**
 * Provides a unified multi-provider client for Google Gemini, Anthropic Claude, and OpenAI via Soup.Session.
 * Supports text and multimodal image inputs with provider-specific request formatting and response parsing.
 */

import Soup from 'gi://Soup?version=3.0'
import GLib from 'gi://GLib'

export class LLMService {
    #session = new Soup.Session()

    async #sendRequest(method, url, headers = {}, bodyObj = null) {
        const msg = Soup.Message.new(method, url)
        for (const [key, value] of Object.entries(headers)) {
            msg.request_headers.append(key, value)
        }
        if (bodyObj !== null) {
            const bodyStr = JSON.stringify(bodyObj)
            const bytes = new GLib.Bytes(new TextEncoder().encode(bodyStr))
            msg.set_request_body_from_bytes('application/json', bytes)
        }

        return new Promise((resolve, reject) => {
            this.#session.send_and_read_async(
                msg,
                GLib.PRIORITY_DEFAULT,
                null,
                (session, res) => {
                    try {
                        const bytes = session.send_and_read_finish(res)
                        const status = msg.get_status()
                        const rawText = bytes ? new TextDecoder().decode(bytes.get_data()) : ''

                        if (status < 200 || status >= 300) {
                            let errorMsg = `HTTP Error ${status}`
                            try {
                                const parsed = JSON.parse(rawText)
                                errorMsg = parsed.error?.message
                                    || parsed.error
                                    || parsed.message
                                    || errorMsg
                            } catch (_) {
                                if (rawText) errorMsg += `: ${rawText.slice(0, 200)}`
                            }
                            reject(new Error(errorMsg))
                            return
                        }

                        let data = null
                        if (rawText) {
                            try {
                                data = JSON.parse(rawText)
                            } catch (e) {
                                reject(new Error('Invalid JSON response from provider'))
                                return
                            }
                        }
                        resolve(data)
                    } catch (e) {
                        reject(e)
                    }
                }
            )
        })
    }

    async #callGoogle({ model, apiKey, systemPrompt, userPrompt, temperature = 0.3, images = [] }) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`
        const parts = [{ text: userPrompt }]
        for (const img of images) {
            if (!img?.base64 || !img?.mimeType) continue
            parts.push({ text: `Reference image for ${img.tag}:` })
            parts.push({
                inline_data: {
                    mime_type: img.mimeType,
                    data: img.base64,
                },
            })
        }

        const body = {
            system_instruction: {
                parts: [{ text: systemPrompt }],
            },
            contents: [{ role: 'user', parts }],
            generationConfig: {
                temperature,
            },
        }

        const data = await this.#sendRequest('POST', url, {
            'Content-Type': 'application/json',
        }, body)

        const text = data?.candidates?.[0]?.content?.parts
            ?.map(p => p.text || '')
            .join('')
            .trim()
        if (!text) {
            throw new Error('No simplified text returned by Google Gemini.')
        }
        return text
    }

    async #callAnthropic({ model, apiKey, systemPrompt, userPrompt, temperature = 0.3, images = [] }) {
        const url = 'https://api.anthropic.com/v1/messages'
        const headers = {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json',
        }

        let userContent = userPrompt
        if (images.length > 0) {
            userContent = [{ type: 'text', text: userPrompt }]
            for (const img of images) {
                if (!img?.base64 || !img?.mimeType) continue
                userContent.push({ type: 'text', text: `Reference image for ${img.tag}:` })
                userContent.push({
                    type: 'image',
                    source: {
                        type: 'base64',
                        media_type: img.mimeType,
                        data: img.base64,
                    },
                })
            }
        }

        const body = {
            model,
            system: systemPrompt,
            messages: [{ role: 'user', content: userContent }],
            max_tokens: 4096,
            temperature: Math.min(1, Math.max(0, temperature)),
        }

        const data = await this.#sendRequest('POST', url, headers, body)
        const text = data?.content
            ?.filter(c => c.type === 'text')
            .map(c => c.text)
            .join('')
            .trim()
        if (!text) {
            throw new Error('No simplified text returned by Anthropic Claude.')
        }
        return text
    }

    async #callOpenAI({ model, apiKey, customBaseUrl, systemPrompt, userPrompt, temperature = 0.3, images = [] }) {
        const baseUrl = (customBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')
        const url = `${baseUrl}/chat/completions`
        const headers = {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        }

        let userContent = userPrompt
        if (images.length > 0) {
            userContent = [{ type: 'text', text: userPrompt }]
            for (const img of images) {
                if (!img?.base64 || !img?.mimeType) continue
                userContent.push({ type: 'text', text: `Reference image for ${img.tag}:` })
                userContent.push({
                    type: 'image_url',
                    image_url: {
                        url: `data:${img.mimeType};base64,${img.base64}`,
                    },
                })
            }
        }

        const body = {
            model,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent },
            ],
            temperature,
        }

        const data = await this.#sendRequest('POST', url, headers, body)
        const text = data?.choices?.[0]?.message?.content?.trim()
        if (!text) {
            throw new Error('No simplified text returned by OpenAI.')
        }
        return text
    }

    async generateSimplification({
        provider,
        model,
        apiKey,
        customBaseUrl,
        systemPrompt,
        userPrompt,
        temperature = 0.3,
        images = [],
    }) {
        if (!apiKey && provider !== 'custom') {
            throw new Error(`API key is missing for ${provider}. Please configure it in AI Reading Settings.`)
        }

        switch (provider) {
            case 'google':
                return this.#callGoogle({ model, apiKey, systemPrompt, userPrompt, temperature, images })
            case 'anthropic':
                return this.#callAnthropic({ model, apiKey, systemPrompt, userPrompt, temperature, images })
            case 'openai':
            case 'custom':
                return this.#callOpenAI({ model, apiKey, customBaseUrl, systemPrompt, userPrompt, temperature, images })
            default:
                throw new Error(`Unsupported AI provider: ${provider}`)
        }
    }
}

export const llmService = new LLMService()
