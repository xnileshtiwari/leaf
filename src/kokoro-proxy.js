/**
 * GJS Soup 3.0 streaming proxy and Docker lifecycle manager for local Kokoro-FastAPI TTS.
 * Handles auto-starting the container on Read Aloud, stopping it on app quit,
 * and platform-aware installation from AI Reading Settings.
 */

import GLib from 'gi://GLib'
import Gio from 'gi://Gio'
import Soup from 'gi://Soup?version=3.0'

const BASE_URL = 'http://localhost:8880'
const CONTAINER_NAME = 'kokoro-tts'
const IMAGE_NAME = 'ghcr.io/remsky/kokoro-fastapi-cpu:latest'

function runCmd(argv) {
    return new Promise(resolve => {
        try {
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
            )
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res)
                    resolve({
                        ok: p.get_successful(),
                        stdout: (stdout || '').trim(),
                        stderr: (stderr || '').trim(),
                    })
                } catch (e) {
                    resolve({ ok: false, stdout: '', stderr: e?.message || String(e) })
                }
            })
        } catch (e) {
            resolve({ ok: false, stdout: '', stderr: e?.message || String(e) })
        }
    })
}

const waitMs = ms => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve()
        return GLib.SOURCE_REMOVE
    })
})

export function detectPlatform() {
    const winEnv = GLib.getenv('OS') || ''
    if (winEnv.toLowerCase().includes('windows')) {
        return {
            os: 'windows',
            label: 'Windows',
            dockerUrl: 'https://docs.docker.com/desktop/install/windows-install/',
        }
    }
    if (GLib.file_test('/System/Library/CoreServices/SystemVersion.plist', GLib.FileTest.EXISTS)) {
        return {
            os: 'macos',
            label: 'macOS',
            dockerUrl: 'https://docs.docker.com/desktop/install/mac-install/',
        }
    }
    const distro = GLib.get_os_info('NAME') || 'Linux'
    return {
        os: 'linux',
        label: distro,
        dockerUrl: 'https://docs.docker.com/engine/install/',
    }
}

export function checkKokoroHealth() {
    return new Promise(resolve => {
        const session = new Soup.Session({ timeout: 3 })
        const msg = Soup.Message.new('GET', `${BASE_URL}/v1/audio/voices`)
        if (!msg) return resolve(false)
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
            try {
                sess.send_and_read_finish(res)
                resolve(msg.get_status() === 200)
            } catch (_) {
                resolve(false)
            }
        })
    })
}

class KokoroServiceManager {
    #startingPromise = null

    hasDocker() {
        return Boolean(GLib.find_program_in_path('docker'))
    }

    async getStatus() {
        const platform = detectPlatform()
        const healthy = await checkKokoroHealth()
        const dockerInstalled = this.hasDocker()
        if (healthy) {
            return { platform, dockerInstalled, containerExists: true, healthy: true }
        }
        let containerExists = false
        if (dockerInstalled) {
            const insp = await runCmd(['docker', 'inspect', CONTAINER_NAME])
            containerExists = insp.ok
        }
        return { platform, dockerInstalled, containerExists, healthy: false }
    }

    async #waitUntilHealthy(maxWaitMs = 90000) {
        const deadline = Date.now() + maxWaitMs
        while (Date.now() < deadline) {
            if (await checkKokoroHealth()) return true
            await waitMs(500)
        }
        return false
    }

    async #startOrCreateContainer(onStatus) {
        const insp = await runCmd(['docker', 'inspect', CONTAINER_NAME])
        if (insp.ok) {
            onStatus?.('Starting Kokoro TTS…')
            const res = await runCmd(['docker', 'start', CONTAINER_NAME])
            if (!res.ok) return { ok: false, error: res.stderr || 'Failed to start kokoro-tts container' }
        } else {
            const img = await runCmd(['docker', 'image', 'inspect', IMAGE_NAME])
            if (!img.ok) {
                onStatus?.('Pulling Kokoro TTS image…')
                const pull = await runCmd(['docker', 'pull', IMAGE_NAME])
                if (!pull.ok) return { ok: false, error: pull.stderr || 'Failed to pull Kokoro TTS image' }
            }
            onStatus?.('Starting Kokoro TTS…')
            const run = await runCmd([
                'docker', 'run', '-d',
                '--name', CONTAINER_NAME,
                '-p', '8880:8880',
                IMAGE_NAME,
            ])
            if (!run.ok) return { ok: false, error: run.stderr || 'Failed to start Kokoro TTS container' }
        }

        const ready = await this.#waitUntilHealthy()
        if (!ready) return { ok: false, error: 'Kokoro TTS timed out while starting' }
        return { ok: true }
    }

    async ensureRunning(onStatus) {
        if (await checkKokoroHealth()) return { ok: true }
        if (this.#startingPromise) return this.#startingPromise

        this.#startingPromise = (async () => {
            if (!this.hasDocker()) {
                return {
                    ok: false,
                    error: 'Docker is not installed. Open AI Settings to install Kokoro TTS.',
                }
            }
            return this.#startOrCreateContainer(onStatus)
        })()

        try {
            return await this.#startingPromise
        } finally {
            this.#startingPromise = null
        }
    }

    async install(onStatus) {
        const platform = detectPlatform()

        if (!this.hasDocker()) {
            onStatus?.(`Installing Docker on ${platform.label}…`)
            let res = { ok: false, stderr: '' }
            if (platform.os === 'linux' && GLib.find_program_in_path('pkexec')) {
                if (GLib.find_program_in_path('pacman')) {
                    res = await runCmd(['pkexec', 'sh', '-c', 'pacman -S --noconfirm docker && systemctl enable --now docker'])
                } else if (GLib.find_program_in_path('apt-get')) {
                    res = await runCmd(['pkexec', 'sh', '-c', 'apt-get update && apt-get install -y docker.io && systemctl enable --now docker'])
                } else if (GLib.find_program_in_path('dnf')) {
                    res = await runCmd(['pkexec', 'sh', '-c', 'dnf install -y docker && systemctl enable --now docker'])
                }
            } else if (platform.os === 'macos' && GLib.find_program_in_path('brew')) {
                res = await runCmd(['brew', 'install', '--cask', 'docker'])
            } else if (platform.os === 'windows' && GLib.find_program_in_path('winget')) {
                res = await runCmd(['winget', 'install', '-e', '--id', 'Docker.DockerDesktop'])
            }

            if (!res.ok || !this.hasDocker()) {
                return {
                    ok: false,
                    needsDockerDownload: true,
                    dockerUrl: platform.dockerUrl,
                    error: `Please install Docker for ${platform.label}, then click Install again.`,
                }
            }
        }

        if (await checkKokoroHealth()) {
            return { ok: true }
        }

        onStatus?.('Pulling Kokoro TTS Docker image (first time may take a few minutes)…')
        const pull = await runCmd(['docker', 'pull', IMAGE_NAME])
        if (!pull.ok) {
            return { ok: false, error: pull.stderr || 'Failed to pull Kokoro TTS image. Make sure Docker daemon is running.' }
        }

        return this.#startOrCreateContainer(onStatus)
    }

    stopOnQuit() {
        if (!this.hasDocker()) return
        try {
            Gio.Subprocess.new(
                ['docker', 'stop', '-t', '2', CONTAINER_NAME],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
            )
        } catch (_) {}
    }
}

export const kokoroService = new KokoroServiceManager()

export class KokoroProxy {
    #session = new Soup.Session({ timeout: 120 })
    #cancellables = new Map()

    checkHealth() {
        return checkKokoroHealth()
    }

    ensureRunning(onStatus) {
        return kokoroService.ensureRunning(onStatus)
    }

    cancel(requestId) {
        const c = this.#cancellables.get(requestId)
        if (c) {
            c.cancel()
            this.#cancellables.delete(requestId)
        }
    }

    cancelAll() {
        for (const c of this.#cancellables.values()) c.cancel()
        this.#cancellables.clear()
    }

    streamSpeech({ requestId, input, voice = 'am_michael', speed = 1.0 }, { onLine, onDone, onError }) {
        this.cancel(requestId)
        const cancellable = new Gio.Cancellable()
        this.#cancellables.set(requestId, cancellable)

        const msg = Soup.Message.new('POST', `${BASE_URL}/dev/captioned_speech`)
        const body = JSON.stringify({
            model: 'kokoro',
            input,
            voice,
            speed,
            response_format: 'pcm',
            stream: true,
        })
        msg.set_request_body_from_bytes(
            'application/json',
            new GLib.Bytes(new TextEncoder().encode(body)),
        )

        this.#session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (sess, res) => {
            let stream
            try {
                stream = sess.send_finish(res)
            } catch (e) {
                this.#cancellables.delete(requestId)
                if (!cancellable.is_cancelled()) onError(e?.message || 'TTS request failed')
                return
            }

            if (msg.get_status() !== 200) {
                this.#cancellables.delete(requestId)
                try { stream.close(null) } catch (_) {}
                if (!cancellable.is_cancelled()) onError(`Kokoro HTTP ${msg.get_status()}`)
                return
            }

            const dataStream = new Gio.DataInputStream({
                base_stream: stream,
                buffer_size: 65536,
            })

            const readNext = () => {
                if (cancellable.is_cancelled()) {
                    try { dataStream.close(null) } catch (_) {}
                    return
                }
                dataStream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (ds, lineRes) => {
                    let line
                    try {
                        [line] = ds.read_line_finish_utf8(lineRes)
                    } catch (e) {
                        this.#cancellables.delete(requestId)
                        try { ds.close(null) } catch (_) {}
                        if (!cancellable.is_cancelled()) onError(e?.message || 'TTS stream error')
                        return
                    }

                    if (line === null) {
                        this.#cancellables.delete(requestId)
                        try { ds.close(null) } catch (_) {}
                        if (!cancellable.is_cancelled()) onDone()
                        return
                    }

                    const trimmed = line.trim()
                    if (trimmed) onLine(trimmed)
                    readNext()
                })
            }

            readNext()
        })
    }
}
