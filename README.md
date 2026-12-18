# Local voice dictation for Pi on Apple Silicon

## Why

Add speech-to-text dictation to your Pi harness. Capture and transcription run locally, without sending audio to a service or using model-provider tokens for transcription.

## What

`pi-cohere-dictation` is a Pi extension for the interactive terminal. Press **F8** once and speak in phrases. Transcripts are inserted at the current cursor while dictation keeps listening, without replacing any text already in your draft. Press **F8** again to stop listening and finish any pending speech. The footer shows whether dictation is listening or processing. Dictation never submits your draft and does not run in RPC or print mode.

## How

FFmpeg captures microphone audio continuously using macOS AVFoundation. A chunk ends at whichever comes first: 400 ms of detected silence after speech, or 15 seconds elapsed since the phrase began. The 15-second cap includes short pauses under 400 ms but excludes leading silence and any overlap from the previous chunk. Silence alone produces no chunks. Detection measures sound levels in 1 ms windows, so timing is approximate and background noise or very quiet speech can affect splits. Small amounts of audio around the boundaries help avoid clipping, but can occasionally repeat a word. A local Python process transcribes each chunk in order, and Pi prefixes each subsequent nonempty transcript with a space. Setup downloads the model; dictation itself works offline.

### Quickstart

1. You’ll need an **Apple Silicon Mac with macOS 14 or later**, a microphone, and several GB of free disk space (the model weights alone are **2.57 GB**). Make sure Pi (verified with 1.10.0), Git, `uv`, and FFmpeg with AVFoundation are on `PATH`. If you use Homebrew, `brew install uv ffmpeg` installs `uv` and FFmpeg.
2. In your **shell**, install the Pi package and run setup:

   ```sh
   pi install git:github.com/ConnorMacdonaldYYC/pi-cohere-dictation
   sh "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/git/github.com/ConnorMacdonaldYYC/pi-cohere-dictation/setup.sh"
   ```

   This uses Pi’s user-level install path. If you passed `--agent-dir` to `pi install`, substitute that directory for `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}`. If you already have a manual copy in your extensions directory, keep only one copy active.

   Setup uses `uv` to provision Python 3.12 if needed, install locked dependencies, and download the pinned checkpoint. It needs internet access but no Cohere or Hugging Face account or API key. The checkout holds `.venv/` and `.cache/`. If setup is interrupted, rerun it to reuse cached downloads. To rebuild the Python environment, remove `.venv/` from the checkout and rerun setup; keep `.cache/` to reuse the weights.
3. Start Pi, or use `/reload` **inside Pi** if it is already open. When macOS prompts on first capture, allow microphone access for the terminal app running Pi. If needed, check **System Settings → Privacy & Security → Microphone**.
4. In the Pi editor, type `Before we ship:` followed by a space. Press **F8**, say “Please add a test for an empty input,” then pause. When the phrase appears in your draft, say “Then rerun the test suite,” without pressing F8 again. Press **F8** when you’re done to stop listening and finish any pending speech. Nothing is sent until you submit the draft. Try **Fn+F8** if macOS treats F8 as a media key.

### Commands

Use these in Pi’s interactive terminal, not in your shell:

| Control | Effect |
| --- | --- |
| **F8** | Start listening, or stop listening and finish pending speech. |
| `/dictate` | Same as F8. Entering a slash command uses the editor, so use F8 when you already have a draft. |
| `/dictate cancel` | Stop listening and discard only the current unfinished chunk. Completed chunks, including the one being transcribed, still finish in order. Text already inserted stays in the draft. |

Only one dictation session can run at a time. If the backlog reaches **20 completed chunks**, including the one being transcribed, dictation warns you and stops listening. It finishes those chunks before you can start another session. Any audio beyond that point is discarded. When you cancel or the backlog fills, the footer shows “stopping microphone” until capture exits.

If capture fails (for example, because a microphone disconnects), Pi reports the error, stops listening, and finishes completed chunks. If transcription fails or exceeds its **90-second timeout**, Pi reports the error, stops capture, and discards all pending audio. If capture is still running, the footer shows “stopping microphone” until it exits. Neither failure removes text already inserted.

### Configuration

Set these environment variables in the **shell before launching Pi**. The settings apply to that Pi process, not to the project. Unset or blank values use the defaults.

| Variable | Default | Accepted values |
| --- | --- | --- |
| `PI_DICTATION_AUDIO_DEVICE` | `default` (FFmpeg input `none:default`) | AVFoundation audio device name or audio index, such as `0`. |
| `PI_DICTATION_LANGUAGE` | `auto` (detect language) | `auto`, `ar`, `de`, `el`, `en`, `es`, `fr`, `it`, `ja`, `ko`, `nl`, `pl`, `pt`, `vi`, `zh`. |

To list microphone names and indices, run this in the shell and look under **AVFoundation audio devices**. FFmpeg may end with an input error after printing the list.

```sh
ffmpeg -hide_banner -f avfoundation -list_devices true -i ''
```

To launch Pi with a specific microphone and set the language to English (useful for short clips), replace `Built-in Microphone` with the name or audio index from your device list:

```sh
PI_DICTATION_AUDIO_DEVICE='Built-in Microphone' PI_DICTATION_LANGUAGE=en pi
```

### Privacy and limits

After setup, transcription uses the local checkpoint offline. Captured audio waits in memory; the extension writes a WAV in a private temporary directory only for the chunk it transcribes. It removes the WAV after use and cleans up the directory when the session ends. On a clean Pi shutdown or `/reload`, the extension terminates capture and transcription and waits for temporary-file cleanup instead of finishing pending chunks. A forced quit or a cleanup error may leave a temporary WAV behind. The extension does not submit the transcript; when you send the draft, it follows Pi’s normal message handling, including any model provider you use.

### Model

The backend uses [`mlx-community/cohere-transcribe-2.0-8bit`](https://huggingface.co/mlx-community/cohere-transcribe-2.0-8bit/tree/062c60e1cbad7fdb2591235b569fb8ba6b709f8b) at revision `062c60e1cbad7fdb2591235b569fb8ba6b709f8b` with `mlx-audio` 0.6.11. This is an 8-bit conversion of the [full 2.15B-parameter Cohere Transcribe 2.0 model](https://huggingface.co/CohereLabs/cohere-transcribe-2.0), not Nano. It returns plain text without word timestamps. Each chunk starts a fresh backend process; Pi does not keep the model loaded between chunks.

### Development checks

From the package checkout in your shell:

- `npm test` runs the lifecycle tests on macOS with Node.js 22.18 or later. They use fake FFmpeg and Python processes: no `npm install`, microphone, or model weights needed.
- `sh test/smoke.sh` checks the real model after setup. It uses macOS `say` with the Samantha voice and compares the transcript with the scripted phrase; it does not open the microphone or need network access.
- GitHub Actions runs the fake-process tests and verifies the locked Python runtime without downloading the model.

### License

The extension code is [MIT-licensed](LICENSE). The model and dependencies retain their own licenses.
