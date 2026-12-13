/**
 * Libadwaita preferences dialog for configuring AI providers, models, API keys, and context window settings.
 * Securely masks API credentials with Adw.PasswordEntryRow and persists changes automatically.
 */

import GObject from 'gi://GObject'
import GLib from 'gi://GLib'
import Gtk from 'gi://Gtk'
import Adw from 'gi://Adw'
import Soup from 'gi://Soup?version=3.0'
import { gettext as _ } from 'gettext'

import { aiSettings, PROVIDERS } from './ai-reader-settings.js'
import { DEFAULT_SYSTEM_PROMPT, DEFAULT_DEFINE_PROMPT, DEFAULT_LEVEL_PROMPTS } from './ai-prompt-builder.js'
import { kokoroService } from './kokoro-proxy.js'

const PROVIDER_KEYS = ['google', 'openai', 'anthropic', 'custom']
const LEVEL_KEYS = ['easy', 'medium', 'maximum']
const TTS_ENGINE_KEYS = ['default', 'kokoro']
const KOKORO_URL = 'http://localhost:8880'

function fetchKokoroVoices() {
    return new Promise(resolve => {
        const session = new Soup.Session({ timeout: 3 })
        const msg = Soup.Message.new('GET', `${KOKORO_URL}/v1/audio/voices`)
        if (!msg) return resolve([])
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (sess, res) => {
            try {
                const bytes = sess.send_and_read_finish(res)
                if (msg.get_status() !== 200 || !bytes) return resolve([])
                const data = JSON.parse(new TextDecoder().decode(bytes.get_data()))
                const ids = (data.voices || []).map(v => typeof v === 'string' ? v : v.id).filter(Boolean)
                resolve(ids)
            } catch (_) {
                resolve([])
            }
        })
    })
}

export const AISettingsDialog = GObject.registerClass({
    GTypeName: 'FoliateAISettingsDialog',
}, class extends Adw.PreferencesDialog {
    constructor(params = {}) {
        super({
            title: _('AI Reading Settings'),
            ...params,
        })

        const settings = aiSettings.getAll()
        const page = new Adw.PreferencesPage()
        this.add(page)

        // 1. Provider & Model Group
        const providerGroup = new Adw.PreferencesGroup({
            title: _('Provider &amp; Model'),
            description: _('Select the language model provider for simplifying book pages.'),
        })
        page.add(providerGroup)

        const providerLabels = PROVIDER_KEYS.map(k => PROVIDERS[k]?.label ?? k)
        const stringList = Gtk.StringList.new(providerLabels)
        const providerRow = new Adw.ComboRow({
            title: _('AI Provider'),
            model: stringList,
        })
        const selectedIndex = Math.max(0, PROVIDER_KEYS.indexOf(settings.provider))
        providerRow.selected = selectedIndex
        providerGroup.add(providerRow)

        const modelRow = new Adw.EntryRow({
            title: _('Simplification Model'),
            text: settings.model || PROVIDERS[settings.provider]?.defaultModel || '',
        })
        providerGroup.add(modelRow)

        const defineModelRow = new Adw.EntryRow({
            title: _('Define in Context Model (optional)'),
            text: settings.defineModel || '',
        })
        providerGroup.add(defineModelRow)

        const customUrlRow = new Adw.EntryRow({
            title: _('Custom Base URL'),
            text: settings.customBaseUrl || '',
        })
        customUrlRow.visible = settings.provider === 'custom'
        providerGroup.add(customUrlRow)

        // 2. API Credentials Group
        const credsGroup = new Adw.PreferencesGroup({
            title: _('API Credentials'),
            description: _('API keys are securely masked and stored in your local configuration.'),
        })
        page.add(credsGroup)

        const keyGoogleRow = new Adw.PasswordEntryRow({
            title: _('Google Gemini API Key'),
            text: settings.apiKeys.google || '',
        })
        credsGroup.add(keyGoogleRow)

        const keyOpenAIRow = new Adw.PasswordEntryRow({
            title: _('OpenAI API Key'),
            text: settings.apiKeys.openai || '',
        })
        credsGroup.add(keyOpenAIRow)

        const keyAnthropicRow = new Adw.PasswordEntryRow({
            title: _('Anthropic Claude API Key'),
            text: settings.apiKeys.anthropic || '',
        })
        credsGroup.add(keyAnthropicRow)

        const keyCustomRow = new Adw.PasswordEntryRow({
            title: _('Custom / Gateway API Key'),
            text: settings.apiKeys.custom || '',
        })
        credsGroup.add(keyCustomRow)

        const updateKeyVisibility = providerId => {
            keyGoogleRow.visible = providerId === 'google'
            keyOpenAIRow.visible = providerId === 'openai'
            keyAnthropicRow.visible = providerId === 'anthropic'
            keyCustomRow.visible = providerId === 'custom'
        }
        updateKeyVisibility(settings.provider)

        // 3. Quality & Context Options
        const qualityGroup = new Adw.PreferencesGroup({
            title: _('Simplification Quality'),
        })
        page.add(qualityGroup)

        const levelIdx = Math.max(0, LEVEL_KEYS.indexOf(settings.simplificationLevel || 'medium'))
        const levelScale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL,
            adjustment: Gtk.Adjustment.new(levelIdx, 0, 2, 1, 1, 0),
            digits: 0,
            round_digits: 0,
            draw_value: false,
            hexpand: true,
        })
        levelScale.set_value(levelIdx)
        levelScale.add_mark(0, Gtk.PositionType.BOTTOM, _('Easy'))
        levelScale.add_mark(1, Gtk.PositionType.BOTTOM, _('Medium'))
        levelScale.add_mark(2, Gtk.PositionType.BOTTOM, _('Maximum'))

        const levelBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 6,
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
        })
        const levelTitle = new Gtk.Label({
            label: _('Explanation Level'),
            xalign: 0,
        })
        const levelSubtitle = new Gtk.Label({
            label: _('Easy clarifies lightly; Maximum explains concepts in detail.'),
            xalign: 0,
            wrap: true,
            css_classes: ['dim-label', 'caption'],
        })
        levelBox.append(levelTitle)
        levelBox.append(levelSubtitle)
        levelBox.append(levelScale)

        const levelRow = new Adw.PreferencesRow({
            activatable: false,
            selectable: false,
            child: levelBox,
        })
        qualityGroup.add(levelRow)

        const betterSwitchRow = new Adw.SwitchRow({
            title: _('Better Simplification'),
            subtitle: _('Supply previous and next page context to improve sentence continuity and narrative flow.'),
            active: settings.betterSimplification ?? true,
        })
        qualityGroup.add(betterSwitchRow)

        const savedPrefetch = typeof settings.prefetchPages === 'number' ? settings.prefetchPages : 2
        const prefetchRow = new Adw.SpinRow({
            title: _('Prefetch Pages Ahead'),
            subtitle: _('Number of upcoming pages to simplify in the background (0 disables prefetching).'),
            digits: 0,
            adjustment: Gtk.Adjustment.new(savedPrefetch, 0, 10, 1, 2, 0),
        })
        prefetchRow.value = savedPrefetch
        qualityGroup.add(prefetchRow)

        // 4. Advanced Settings (collapsed by default)
        const advancedGroup = new Adw.PreferencesGroup()
        page.add(advancedGroup)

        const advancedExpander = new Adw.ExpanderRow({
            title: _('Advanced Settings'),
            subtitle: _('Temperature, system prompt, level prompts, and define/context prompt'),
            expanded: false,
        })
        advancedGroup.add(advancedExpander)

        const savedTemp = typeof settings.temperature === 'number' ? settings.temperature : 0.3
        const tempRow = new Adw.SpinRow({
            title: _('Temperature'),
            subtitle: _('Lower values are more faithful; higher values are more creative.'),
            digits: 1,
            adjustment: Gtk.Adjustment.new(savedTemp, 0.0, 2.0, 0.1, 0.2, 0),
        })
        tempRow.value = savedTemp
        advancedExpander.add_row(tempRow)

        const promptBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
        })
        const promptHeader = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        })
        const promptLabel = new Gtk.Label({
            label: _('System Prompt'),
            xalign: 0,
            hexpand: true,
        })
        const resetPromptBtn = new Gtk.Button({
            label: _('Reset'),
            css_classes: ['flat'],
        })
        promptHeader.append(promptLabel)
        promptHeader.append(resetPromptBtn)

        const promptView = new Gtk.TextView({
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 8,
            bottom_margin: 8,
            left_margin: 8,
            right_margin: 8,
        })
        const promptBuffer = promptView.get_buffer()
        promptBuffer.set_text(settings.customSystemPrompt || DEFAULT_SYSTEM_PROMPT, -1)

        const promptScroll = new Gtk.ScrolledWindow({
            min_content_height: 150,
            max_content_height: 240,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            has_frame: true,
            child: promptView,
        })
        promptBox.append(promptHeader)
        promptBox.append(promptScroll)

        const promptRow = new Adw.PreferencesRow({
            activatable: false,
            selectable: false,
            child: promptBox,
        })
        advancedExpander.add_row(promptRow)

        const draftLevelPrompts = { ...(settings.levelPrompts || {}) }
        let activePromptLevel = LEVEL_KEYS[levelIdx] || 'medium'

        const levelPromptBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
        })
        const levelPromptHeader = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        })
        const levelPromptLabel = new Gtk.Label({
            label: _('Level Prompt'),
            xalign: 0,
            hexpand: true,
        })
        const levelPromptDrop = Gtk.DropDown.new_from_strings([_('Easy'), _('Medium'), _('Maximum')])
        levelPromptDrop.selected = levelIdx
        const resetLevelPromptBtn = new Gtk.Button({
            label: _('Reset'),
            css_classes: ['flat'],
        })
        levelPromptHeader.append(levelPromptLabel)
        levelPromptHeader.append(levelPromptDrop)
        levelPromptHeader.append(resetLevelPromptBtn)

        const levelPromptView = new Gtk.TextView({
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 8,
            bottom_margin: 8,
            left_margin: 8,
            right_margin: 8,
        })
        const levelPromptBuffer = levelPromptView.get_buffer()
        levelPromptBuffer.set_text(
            draftLevelPrompts[activePromptLevel] || DEFAULT_LEVEL_PROMPTS[activePromptLevel],
            -1,
        )

        const levelPromptScroll = new Gtk.ScrolledWindow({
            min_content_height: 120,
            max_content_height: 220,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            has_frame: true,
            child: levelPromptView,
        })
        levelPromptBox.append(levelPromptHeader)
        levelPromptBox.append(levelPromptScroll)

        const levelPromptRow = new Adw.PreferencesRow({
            activatable: false,
            selectable: false,
            child: levelPromptBox,
        })
        advancedExpander.add_row(levelPromptRow)

        const defineBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
        })
        const defineHeader = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 8,
        })
        const defineLabel = new Gtk.Label({
            label: _('Define / Context Prompt'),
            xalign: 0,
            hexpand: true,
        })
        const resetDefineBtn = new Gtk.Button({
            label: _('Reset'),
            css_classes: ['flat'],
        })
        defineHeader.append(defineLabel)
        defineHeader.append(resetDefineBtn)

        const defineView = new Gtk.TextView({
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 8,
            bottom_margin: 8,
            left_margin: 8,
            right_margin: 8,
        })
        const defineBuffer = defineView.get_buffer()
        defineBuffer.set_text(settings.customDefinePrompt || DEFAULT_DEFINE_PROMPT, -1)

        const defineScroll = new Gtk.ScrolledWindow({
            min_content_height: 120,
            max_content_height: 220,
            vscrollbar_policy: Gtk.PolicyType.AUTOMATIC,
            hscrollbar_policy: Gtk.PolicyType.NEVER,
            has_frame: true,
            child: defineView,
        })
        defineBox.append(defineHeader)
        defineBox.append(defineScroll)

        const defineRow = new Adw.PreferencesRow({
            activatable: false,
            selectable: false,
            child: defineBox,
        })
        advancedExpander.add_row(defineRow)

        // 4. Read-Aloud (TTS) Group
        const ttsGroup = new Adw.PreferencesGroup({
            title: _('Read-Aloud (TTS)'),
            description: _('Choose between the default system TTS and local Kokoro TTS with word highlighting.'),
        })
        page.add(ttsGroup)

        const ttsEngineRow = new Adw.ComboRow({
            title: _('TTS Engine'),
            model: Gtk.StringList.new([
                _('Default (Speech Dispatcher)'),
                _('Kokoro TTS (Local)'),
            ]),
        })
        ttsEngineRow.selected = Math.max(0, TTS_ENGINE_KEYS.indexOf(settings.ttsEngine || 'kokoro'))
        ttsGroup.add(ttsEngineRow)

        let kokoroVoices = [settings.kokoroVoice || 'am_michael']
        const kokoroVoiceRow = new Adw.ComboRow({
            title: _('Kokoro Voice'),
            subtitle: _('Voices from local Kokoro server (localhost:8880)'),
            model: Gtk.StringList.new(kokoroVoices),
            visible: (settings.ttsEngine || 'kokoro') === 'kokoro',
        })
        ttsGroup.add(kokoroVoiceRow)

        const kokoroSetupBtn = new Gtk.Button({
            label: _('Install'),
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        })
        const kokoroSetupRow = new Adw.ActionRow({
            title: _('Kokoro TTS Service'),
            subtitle: _('Checking platform and Docker status…'),
            visible: (settings.ttsEngine || 'kokoro') === 'kokoro',
        })
        kokoroSetupRow.add_suffix(kokoroSetupBtn)
        ttsGroup.add(kokoroSetupRow)

        const refreshKokoroStatus = () => {
            kokoroService.getStatus().then(({ platform, dockerInstalled, containerExists, healthy }) => {
                if (healthy) {
                    kokoroSetupRow.subtitle = `${_('Running')} (${platform.label})`
                    kokoroSetupBtn.label = _('Ready')
                    kokoroSetupBtn.sensitive = false
                } else if (containerExists) {
                    kokoroSetupRow.subtitle = `${_('Installed — starts automatically on Read Aloud')} (${platform.label})`
                    kokoroSetupBtn.label = _('Start')
                    kokoroSetupBtn.sensitive = true
                } else if (dockerInstalled) {
                    kokoroSetupRow.subtitle = `${_('Docker detected — click Install to pull Kokoro TTS')} (${platform.label})`
                    kokoroSetupBtn.label = _('Install')
                    kokoroSetupBtn.sensitive = true
                } else {
                    kokoroSetupRow.subtitle = `${_('Docker not found — click Install for')} ${platform.label}`
                    kokoroSetupBtn.label = _('Install')
                    kokoroSetupBtn.sensitive = true
                }
            })
        }

        let updatingVoiceList = false
        const loadVoices = () => {
            fetchKokoroVoices().then(ids => {
                if (!ids.length) return
                updatingVoiceList = true
                const cur = aiSettings.get('kokoroVoice') || 'am_michael'
                kokoroVoices = ids.includes(cur) ? ids : [cur, ...ids]
                kokoroVoiceRow.model = Gtk.StringList.new(kokoroVoices)
                kokoroVoiceRow.selected = Math.max(0, kokoroVoices.indexOf(cur))
                updatingVoiceList = false
            })
        }
        if (kokoroVoiceRow.visible) {
            loadVoices()
            refreshKokoroStatus()
        }

        kokoroSetupBtn.connect('clicked', () => {
            kokoroSetupBtn.sensitive = false
            kokoroSetupBtn.label = _('Installing…')
            kokoroService.install(statusMsg => {
                kokoroSetupRow.subtitle = statusMsg
            }).then(res => {
                if (res.ok) {
                    this.add_toast(new Adw.Toast({ title: _('Kokoro TTS is ready'), timeout: 3 }))
                    loadVoices()
                } else {
                    kokoroSetupRow.subtitle = res.error || _('Installation failed')
                    this.add_toast(new Adw.Toast({ title: res.error || _('Installation failed'), timeout: 5 }))
                    if (res.needsDockerDownload && res.dockerUrl) {
                        new Gtk.UriLauncher({ uri: res.dockerUrl }).launch(this.root, null, null)
                    }
                }
                refreshKokoroStatus()
            })
        })

        // Action buttons (Clear Cache + Save Settings)
        const actionGroup = new Adw.PreferencesGroup()
        page.add(actionGroup)
        const actionBox = new Gtk.Box({
            orientation: Gtk.Orientation.HORIZONTAL,
            spacing: 12,
            halign: Gtk.Align.CENTER,
            margin_top: 6,
            margin_bottom: 6,
        })
        const clearCacheBtn = new Gtk.Button({
            label: _('Clear Cache'),
            css_classes: ['pill'],
        })
        const saveBtn = new Gtk.Button({
            label: _('Save Settings'),
            css_classes: ['suggested-action', 'pill'],
        })
        actionBox.append(clearCacheBtn)
        actionBox.append(saveBtn)
        actionGroup.add(actionBox)

        clearCacheBtn.connect('clicked', () => {
            aiSettings.clearCache()
            this.add_toast(new Adw.Toast({ title: _('Simplified page cache cleared'), timeout: 2 }))
        })

        const saveAll = () => {
            prefetchRow.update()
            tempRow.update()
            const currentProvider = PROVIDER_KEYS[providerRow.selected] || 'google'
            const levelIndex = Math.min(2, Math.max(0, Math.round(levelScale.get_value())))
            const promptText = promptBuffer.get_text(
                promptBuffer.get_start_iter(),
                promptBuffer.get_end_iter(),
                false,
            ).trim()
            const levelPromptText = levelPromptBuffer.get_text(
                levelPromptBuffer.get_start_iter(),
                levelPromptBuffer.get_end_iter(),
                false,
            ).trim()
            draftLevelPrompts[activePromptLevel] =
                levelPromptText === DEFAULT_LEVEL_PROMPTS[activePromptLevel] ? '' : levelPromptText
            const defineText = defineBuffer.get_text(
                defineBuffer.get_start_iter(),
                defineBuffer.get_end_iter(),
                false,
            ).trim()
            const engine = TTS_ENGINE_KEYS[ttsEngineRow.selected] || 'kokoro'
            const voice = kokoroVoices[kokoroVoiceRow.selected] || settings.kokoroVoice || 'am_michael'

            aiSettings.update({
                provider: currentProvider,
                model: modelRow.text.trim(),
                defineModel: defineModelRow.text.trim(),
                customBaseUrl: customUrlRow.text.trim(),
                simplificationLevel: LEVEL_KEYS[levelIndex],
                betterSimplification: betterSwitchRow.active,
                prefetchPages: Math.max(0, Math.round(prefetchRow.value)),
                temperature: Math.round(tempRow.value * 10) / 10,
                customSystemPrompt: promptText === DEFAULT_SYSTEM_PROMPT ? '' : promptText,
                levelPrompts: { ...draftLevelPrompts },
                customDefinePrompt: defineText === DEFAULT_DEFINE_PROMPT ? '' : defineText,
                ttsEngine: engine,
                kokoroVoice: voice,
                apiKeys: {
                    google: keyGoogleRow.text.trim(),
                    openai: keyOpenAIRow.text.trim(),
                    anthropic: keyAnthropicRow.text.trim(),
                    custom: keyCustomRow.text.trim(),
                },
            })
            this.add_toast(new Adw.Toast({ title: _('Settings saved'), timeout: 2 }))
        }
        saveBtn.connect('clicked', saveAll)

        // Event Handlers
        let updatingModel = false
        providerRow.connect('notify::selected', () => {
            const currentProvider = PROVIDER_KEYS[providerRow.selected] || 'google'
            customUrlRow.visible = currentProvider === 'custom'
            updateKeyVisibility(currentProvider)

            updatingModel = true
            const defaultModel = PROVIDERS[currentProvider]?.defaultModel || ''
            const defaultDefineModel = PROVIDERS[currentProvider]?.defaultDefineModel || ''
            modelRow.text = defaultModel
            defineModelRow.text = defaultDefineModel
            updatingModel = false

            aiSettings.update({
                provider: currentProvider,
                model: defaultModel,
                defineModel: defaultDefineModel,
            })
        })

        modelRow.connect('notify::text', () => {
            if (updatingModel) return
            aiSettings.set('model', modelRow.text.trim())
        })

        defineModelRow.connect('notify::text', () => {
            if (updatingModel) return
            aiSettings.set('defineModel', defineModelRow.text.trim())
        })

        customUrlRow.connect('notify::text', () => {
            aiSettings.set('customBaseUrl', customUrlRow.text.trim())
        })

        keyGoogleRow.connect('notify::text', () => {
            aiSettings.setApiKey('google', keyGoogleRow.text.trim())
        })

        keyOpenAIRow.connect('notify::text', () => {
            aiSettings.setApiKey('openai', keyOpenAIRow.text.trim())
        })

        keyAnthropicRow.connect('notify::text', () => {
            aiSettings.setApiKey('anthropic', keyAnthropicRow.text.trim())
        })

        keyCustomRow.connect('notify::text', () => {
            aiSettings.setApiKey('custom', keyCustomRow.text.trim())
        })

        let updatingLevelPrompt = false
        const loadLevelPromptIntoEditor = levelKey => {
            activePromptLevel = levelKey
            updatingLevelPrompt = true
            levelPromptBuffer.set_text(
                draftLevelPrompts[levelKey] || DEFAULT_LEVEL_PROMPTS[levelKey],
                -1,
            )
            updatingLevelPrompt = false
        }

        levelScale.connect('value-changed', () => {
            const idx = Math.min(2, Math.max(0, Math.round(levelScale.get_value())))
            const levelKey = LEVEL_KEYS[idx]
            aiSettings.set('simplificationLevel', levelKey)
            if (levelPromptDrop.selected !== idx) levelPromptDrop.selected = idx
        })

        levelPromptDrop.connect('notify::selected', () => {
            const idx = Math.min(2, Math.max(0, levelPromptDrop.selected))
            const nextKey = LEVEL_KEYS[idx] || 'medium'
            if (nextKey !== activePromptLevel) loadLevelPromptIntoEditor(nextKey)
        })

        levelPromptBuffer.connect('changed', () => {
            if (updatingLevelPrompt) return
            const text = levelPromptBuffer.get_text(
                levelPromptBuffer.get_start_iter(),
                levelPromptBuffer.get_end_iter(),
                false,
            ).trim()
            draftLevelPrompts[activePromptLevel] =
                text === DEFAULT_LEVEL_PROMPTS[activePromptLevel] ? '' : text
        })

        resetLevelPromptBtn.connect('clicked', () => {
            draftLevelPrompts[activePromptLevel] = ''
            loadLevelPromptIntoEditor(activePromptLevel)
            aiSettings.update({ levelPrompts: { ...draftLevelPrompts } })
        })

        betterSwitchRow.connect('notify::active', () => {
            aiSettings.set('betterSimplification', betterSwitchRow.active)
        })

        prefetchRow.connect('notify::value', () => {
            aiSettings.set('prefetchPages', Math.max(0, Math.round(prefetchRow.value)))
        })

        tempRow.connect('notify::value', () => {
            aiSettings.set('temperature', Math.round(tempRow.value * 10) / 10)
        })

        resetPromptBtn.connect('clicked', () => {
            promptBuffer.set_text(DEFAULT_SYSTEM_PROMPT, -1)
            aiSettings.set('customSystemPrompt', '')
        })

        resetDefineBtn.connect('clicked', () => {
            defineBuffer.set_text(DEFAULT_DEFINE_PROMPT, -1)
            aiSettings.set('customDefinePrompt', '')
        })

        ttsEngineRow.connect('notify::selected', () => {
            const engine = TTS_ENGINE_KEYS[ttsEngineRow.selected] || 'kokoro'
            kokoroVoiceRow.visible = engine === 'kokoro'
            kokoroSetupRow.visible = engine === 'kokoro'
            aiSettings.set('ttsEngine', engine)
            if (engine === 'kokoro') {
                loadVoices()
                refreshKokoroStatus()
            }
        })

        kokoroVoiceRow.connect('notify::selected', () => {
            if (updatingVoiceList) return
            const voice = kokoroVoices[kokoroVoiceRow.selected]
            if (voice) aiSettings.set('kokoroVoice', voice)
        })
    }
})
