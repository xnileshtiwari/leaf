/**
 * In-memory cache and in-flight request deduplicator for AI-simplified book pages.
 * Supports dual lookup by location key and content hash so identical pages never trigger duplicate API calls.
 */

export class AIPageCache {
    #cache = new Map()
    #pending = new Map()

    makeKey(bookKey, key) {
        return `${bookKey || 'book'}::${key}`
    }

    get(bookKey, key) {
        return this.#cache.get(this.makeKey(bookKey, key)) ?? null
    }

    has(bookKey, key) {
        return this.#cache.has(this.makeKey(bookKey, key))
    }

    set(bookKey, keys, value) {
        const keyList = Array.isArray(keys) ? keys : [keys]
        for (const k of keyList) {
            if (!k) continue
            const fullKey = this.makeKey(bookKey, k)
            this.#cache.set(fullKey, value)
            this.#pending.delete(fullKey)
        }
    }

    getPending(bookKey, key) {
        return this.#pending.get(this.makeKey(bookKey, key)) ?? null
    }

    setPending(bookKey, keys, promise) {
        const keyList = (Array.isArray(keys) ? keys : [keys]).filter(Boolean)
        const fullKeys = keyList.map(k => this.makeKey(bookKey, k))
        for (const fk of fullKeys) this.#pending.set(fk, promise)

        promise
            .then(result => {
                if (result) {
                    this.set(bookKey, keyList, result)
                } else {
                    for (const fk of fullKeys) this.#pending.delete(fk)
                }
            })
            .catch(() => {
                for (const fk of fullKeys) this.#pending.delete(fk)
            })
    }

    clearPending() {
        this.#pending.clear()
    }

    clearBook(bookKey) {
        const prefix = `${bookKey || 'book'}::`
        for (const key of this.#cache.keys()) {
            if (key.startsWith(prefix)) this.#cache.delete(key)
        }
        for (const key of this.#pending.keys()) {
            if (key.startsWith(prefix)) this.#pending.delete(key)
        }
    }

    clearAll() {
        this.#cache.clear()
        this.#pending.clear()
    }
}

export const aiPageCache = new AIPageCache()
