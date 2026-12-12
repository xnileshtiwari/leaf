<p align="center">
  <img src="data/io.github.xnileshtiwari.Leaf.png" width="128" alt="Leaf Logo">
</p>

<h1 align="center">Leaf</h1>

<p align="center">
  An open-source, AI-powered desktop e-book reader built on <a href="https://github.com/johnfactotum/foliate">Foliate</a>.<br>
  Read EPUB, MOBI, AZW3, FB2, and CBZ books with on-demand AI page simplification, context-aware definitions, and natural-sounding local neural read-aloud.
</p>

### Demo (AI Reading + Natural Voice Read-Aloud)

<video src="data/screenshots/leaf-ai-demo.mp4" controls width="100%"></video>

*[Watch demo video with sound](data/screenshots/leaf-ai-demo.mp4)*

![Leaf Reading View](data/screenshots/theme-light.png)

## AI-Powered Features

### Define in Context
Select any word, phrase, character, or concept to get a concise explanation grounded in the exact book, chapter, and surrounding paragraphs. You can optionally assign a faster, lighter model just for definitions.

![Define in Context Demo](data/screenshots/define-context.gif)

### AI Reading Mode (`Alt+A`)
Simplify dense chapters or technical pages on the fly while preserving structure, diagrams, and LaTeX math (rendered with KaTeX). Always starts **off by default** when you open Leaf.

- Three explanation levels: **Easy**, **Medium**, and **Maximum**
- **Better Simplification**: supplies previous and next page context for smooth continuity across page turns
- **Background Prefetch**: pre-simplifies upcoming pages ahead of you (configurable 0–10 pages)
- **Persistent Highlights**: highlight text inside AI-simplified pages

![AI Reading Settings](data/screenshots/ai-settings.png)

### Editable System, Level & Define Prompts
Fine-tune exactly how Leaf simplifies and explains text. Edit the **System Prompt**, individual **Easy / Medium / Maximum Level Prompts**, **Define / Context Prompt**, and **Temperature** directly inside *AI Reading Settings → Advanced Settings* — with one-click reset back to defaults.

![Editable Prompts in AI Settings](data/screenshots/custom-prompts.png)

### Natural-Sounding Read-Aloud (Kokoro TTS)
- Local, offline neural text-to-speech powered by [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) with real-time **word-by-word highlighting**
- Defaults to **`am_michael`**, a natural audiobook voice, with speed control and voice switching
- Works in both standard reading mode and AI Simplified mode
- **One-click setup**: click **Install** in *AI Reading Settings → Read-Aloud (TTS)* (detects Linux, macOS, and Windows)
- **Zero background overhead**: starts the Kokoro Docker container automatically when you press Read Aloud, and stops it automatically when you quit Leaf

## Multiple Themes & Annotations

Switch seamlessly between clean light, dark, charcoal gray, and warm olive reading themes, with colored highlights, squiggly underlines, and inline notes.

| Light | Dark |
| --- | --- |
| ![Light Theme](data/screenshots/theme-light.png) | ![Dark Theme](data/screenshots/theme-dark.png) |

| Gray | Olive |
| --- | --- |
| ![Gray Theme](data/screenshots/theme-gray.png) | ![Olive Theme](data/screenshots/theme-olive.png) |

| Squiggly Highlights | Notes & Annotations |
| --- | --- |
| ![Squiggly Highlight](data/screenshots/highlight-squiggly.png) | ![Annotations Popover](data/screenshots/annotations.png) |

## Supported AI Providers & Models

Configure your provider and API key in **AI Reading Settings** (keys are masked and stored locally on your machine). Any valid model ID for a provider can be typed into the model field.

| Provider | Built-in Models | Notes |
| --- | --- | --- |
| <img src="data/logos/gemini-color.svg" width="18" height="18" valign="middle">&nbsp; **Google Gemini** | `gemini-2.5-flash` (default), `gemini-2.5-pro`, `gemini-2.5-flash-lite`, `gemini-3-flash-preview` | Multimodal (supports book images/diagrams) |
| <img src="data/logos/openai.svg" width="18" height="18" valign="middle">&nbsp; **OpenAI** | `gpt-5-mini`, `gpt-5`, `gpt-4.1-mini`, `gpt-4.1`, `gpt-4o-mini` | Multimodal |
| <img src="data/logos/anthropic.svg" width="18" height="18" valign="middle">&nbsp; **Anthropic Claude** | `claude-sonnet-4-6`, `claude-haiku-4-5`, `claude-opus-4-6` | Multimodal |
| <img src="data/logos/ollama.svg" width="18" height="18" valign="middle">&nbsp; **Ollama / Custom (OpenAI-Compatible)** | Any model ID (`gpt-5-mini`, local models, etc.) | Works with Ollama, OpenRouter, LM Studio, vLLM, LiteLLM via Custom Base URL |

## Installation

### Runtime Dependencies

- `gjs` (>= 1.82)
- `gtk4` (>= 4.12)
- `libadwaita` (>= 1.8; `gir1.2-adw-1` on Debian/Ubuntu)
- `webkitgtk-6.0` (`webkitgtk6.0` on Fedora; `gir1.2-webkit-6.0` on Debian/Ubuntu)

#### Optional Dependencies

- **Natural Voice Read-Aloud (Recommended)**: [Docker](https://docs.docker.com/get-docker/) — Leaf can install/pull the Kokoro TTS container for you from **AI Reading Settings → Read-Aloud (TTS) → Install**.
- **System Fallback TTS**: `speech-dispatcher` and `espeak-ng`
- **Auto-hyphenation**: e.g. `hyphen-en`
- **File tracking**: `tracker` (>= 3) and `tracker-miners`

### Clone & Build from Source

No git submodules required — `leaf-js` is bundled directly in the repository.

```bash
git clone https://github.com/xnileshtiwari/leaf.git
cd leaf
```

Build dependencies: `meson` (>= 0.59), `ninja`, `pkg-config`, `gettext`.

```bash
meson setup _build --prefix ~/.local
meson compile -C _build
meson install -C _build
```

Launch Leaf:

```bash
~/.local/bin/leaf
```

#### Run without Installing

```bash
glib-compile-schemas data
GSETTINGS_SCHEMA_DIR=data gjs -m src/main.js
```

### Natural Voice (Kokoro TTS) Setup

1. Open **AI Reading Settings** in Leaf.
2. Under **Read-Aloud (TTS)**, make sure **Kokoro TTS (Local)** is selected (default) and click **Install**.
3. Leaf checks your platform (Linux / macOS / Windows), installs or pulls `ghcr.io/remsky/kokoro-fastapi-cpu:latest`, and starts the service.
4. From then on, pressing **Read Aloud** starts Kokoro automatically and quitting Leaf stops it.

## License & Credits

Leaf is a fork of [Foliate](https://github.com/johnfactotum/foliate) by John Factotum, licensed under the [GNU General Public License v3.0](https://www.gnu.org/licenses/gpl.html).

Bundled libraries:

- **leaf-js** (based on [foliate-js](https://github.com/johnfactotum/foliate-js)), MIT licensed.
- [KaTeX](https://katex.org/), MIT licensed.
- [zip.js](https://github.com/gildas-lormeau/zip.js), BSD-3-Clause licensed.
- [fflate](https://github.com/101arrowz/fflate), MIT licensed.
- [PDF.js](https://github.com/mozilla/pdf.js), Apache License 2.0.
