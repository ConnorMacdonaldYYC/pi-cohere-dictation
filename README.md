# Local voice dictation for Pi on Apple Silicon

## Why

When typing a long Pi prompt interrupts your train of thought, say the next part instead. Dictation puts your words into the draft you already started, right at the cursor. You can fix the transcript before sending it, and the audio stays on your Mac.

## What

`pi-cohere-dictation` is a Pi extension for the interactive terminal. Press **F8** to start recording and **F8** again to stop and transcribe. The footer shows what’s happening. When the transcript is ready, Pi inserts it at the cursor without replacing your draft or submitting it. The extension does not record in RPC or print mode.

## How

FFmpeg records from your microphone using macOS AVFoundation. When recording stops, a local Python process transcribes the audio. Setup downloads the model; dictation itself works offline.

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
4. In the Pi editor, type `Before we ship:` followed by a space. Press **F8**, say “Please add a test for an empty input,” then press **F8** again. The footer shows recording and then local transcription. You should see an editable draft like `Before we ship: Please add a test for an empty input.` Nothing is sent until you submit it. Try **Fn+F8** if macOS treats F8 as a media key.

### Commands

Use these in Pi’s interactive terminal, not in your shell:

| Control | Effect |
| --- | --- |
| **F8** | Start recording or stop and transcribe. Preserves the existing draft and inserts text at the cursor. |
| `/dictate` | Toggle recording if F8 is unavailable. Entering a slash command uses the editor, so use F8 when you already have a draft. |
| `/dictate cancel` | Discard an active recording or transcription without inserting text. |

Only one dictation can run at a time. At 60 seconds, recording stops automatically and transcription starts once FFmpeg finishes writing the audio. The backend has a separate 90-second timeout starting when it launches.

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

After setup, transcription uses the local checkpoint offline. The extension records to a WAV in a private temporary directory. It cleans up the file on completion, failure, cancellation, or clean Pi shutdown or reload. A forced quit or a cleanup error may leave the file behind. The extension does not submit the transcript; when you send the draft, it follows Pi’s normal message handling, including any model provider you use.

### Model

The backend uses [`mlx-community/cohere-transcribe-2.0-8bit`](https://huggingface.co/mlx-community/cohere-transcribe-2.0-8bit/tree/062c60e1cbad7fdb2591235b569fb8ba6b709f8b) at revision `062c60e1cbad7fdb2591235b569fb8ba6b709f8b` with `mlx-audio` 0.6.11. This is an 8-bit conversion of the [full 2.15B-parameter Cohere Transcribe 2.0 model](https://huggingface.co/CohereLabs/cohere-transcribe-2.0), not Nano. It returns plain text without word timestamps. Each dictation starts a fresh backend process; Pi does not keep the model loaded between recordings.

### Development checks

From the package checkout in your shell:

- `npm test` runs the lifecycle tests on macOS with Node.js 22.18 or later. They use fake FFmpeg and Python processes: no `npm install`, microphone, or model weights needed.
- `sh test/smoke.sh` checks the real model after setup. It uses macOS `say` with the Samantha voice and compares the transcript with the scripted phrase; it does not open the microphone or need network access.
- GitHub Actions runs the fake-process tests and verifies the locked Python runtime without downloading the model.

### License

The extension code is [MIT-licensed](LICENSE). The model and dependencies retain their own licenses.
