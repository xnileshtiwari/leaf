/**
 * Manages configuration and credentials for AI-assisted reading with JSON file persistence.
 * Provides default provider models, schema migration, and load/save methods.
 */

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import * as utils from './utils.js'

export const PROVIDERS = {
    google: {
        id: 'google',
        label: 'Google Gemini',
        defaultModel: 'gemini-3.8-flash',
        defaultDefineModel: 'gemini-3.1-flash-lite',
        models: ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemini-3-flash-preview'],
    },
    openai: {
        id: 'openai',
        label: 'OpenAI',
        defaultModel: 'gpt-5-mini',
        models: ['gpt-5-mini', 'gpt-5', 'gpt-4.1-mini', 'gpt-4.1', 'gpt-4o-mini'],
    },
    anthropic: {
        id: 'anthropic',
        label: 'Anthropic Claude',
        defaultModel: 'claude-sonnet-4-6',
        models: ['claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-opus-4-6'],
    },
    custom: {
        id: 'custom',
        label: 'Custom (OpenAI-Compatible)',
        defaultModel: 'gpt-5-mini',
        models: ['gpt-5-mini'],
    },
}

const DEFAULT_SETTINGS = {
    enabled: false,
    provider: 'google',
    model: 'gemini-3.8-flash',
    defineModel: 'gemini-3.1-flash-lite',
    customBaseUrl: '',
    betterSimplification: true,
    simplificationLevel: 'medium',
    prefetchPages: 2,
    temperature: 0.3,
    customSystemPrompt: '',
    customDefinePrompt: '',
    levelPrompts: {
        easy: '',
        medium: '',
        maximum: '',
    },
    ttsEngine: 'kokoro',
    kokoroVoice: 'am_michael',
    apiKeys: {
        google: '',
        openai: '',
        anthropic: '',
        custom: '',
    },
}

class AISettingsStore {
    #storage = new utils.JSONStorage(pkg.configdir, 'ai-settings', 2)
    #listeners = new Set()
    #cacheClearListeners = new Set()

    constructor() {
        this.#storage.connect('externally-modified', () => this.#notify())
    }

    onCacheClear(callback) {
        this.#cacheClearListeners.add(callback)
        return () => this.#cacheClearListeners.delete(callback)
    }

    clearCache() {
        for (const listener of this.#cacheClearListeners) {
            try {
                listener()
            } catch (e) {
                console.error(e)
            }
        }
    }

    #notify() {
        const data = this.getAll()
        for (const listener of this.#listeners) {
            try {
                listener(data)
            } catch (e) {
                console.error(e)
            }
        }
    }

    subscribe(callback) {
        this.#listeners.add(callback)
        return () => this.#listeners.delete(callback)
    }

    getAll() {
        const raw = this.#storage.export()
        return {
            ...DEFAULT_SETTINGS,
            ...raw,
            levelPrompts: {
                ...DEFAULT_SETTINGS.levelPrompts,
                ...(raw.levelPrompts ?? {}),
            },
            apiKeys: {
                ...DEFAULT_SETTINGS.apiKeys,
                ...(raw.apiKeys ?? {}),
            },
        }
    }

    get(key) {
        return this.getAll()[key]
    }

    set(key, value) {
        this.#storage.set(key, value, false)
        this.#storage.saveNow()
        this.#notify()
    }

    update(partial) {
        const current = this.getAll()
        const updated = {
            ...current,
            ...partial,
            levelPrompts: {
                ...current.levelPrompts,
                ...(partial.levelPrompts ?? {}),
            },
            apiKeys: {
                ...current.apiKeys,
                ...(partial.apiKeys ?? {}),
            },
        }
        for (const [k, v] of Object.entries(updated)) {
            this.#storage.set(k, v, false)
        }
        this.#storage.saveNow()
        this.#notify()
    }

    getApiKey(provider) {
        const keys = this.get('apiKeys') ?? {}
        return keys[provider] ?? ''
    }

    setApiKey(provider, key) {
        const currentKeys = this.get('apiKeys') ?? {}
        this.update({
            apiKeys: {
                ...currentKeys,
                [provider]: key,
            },
        })
    }
}

export const aiSettings = new AISettingsStore()
