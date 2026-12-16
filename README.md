# Cohere Dictation for Pi

**F8** starts recording in Pi’s interactive terminal; **F8** again stops and transcribes. Try **Fn+F8** if macOS treats F8 as a media key. The transcript is pasted at the editor’s current cursor, without replacing the draft or sending anything. Review and edit it before pressing Enter. The footer shows recording and transcription progress.

`/dictate` toggles recording if the shortcut isn’t available; `/dictate cancel` discards an active recording or transcription. Use F8 to preserve a draft (entering a slash command uses the editor). Recording stops automatically at 60 seconds. Audio is held in a private temporary directory and removed on completion, failure, cancellation, or clean Pi shutdown/reload.

## Install from GitHub

Record and transcribe on an **Apple Silicon Mac with macOS 14 or newer**, a microphone, and sufficient free disk space for the Python environment and model. This extension is for Pi’s interactive terminal (verified on Pi 1.10.0); it does not record in RPC or print mode. Install Git, `uv`, and FFmpeg with AVFoundation and make them available on `PATH` (for example, `brew install uv ffmpeg`).

```sh
pi install git:github.com/ConnorMacdonaldYYC/pi-cohere-dictation
sh "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/git/github.com/ConnorMacdonaldYYC/pi-cohere-dictation/setup.sh"
```

The second command assumes a user-level install. If you passed `--agent-dir` to Pi, use that directory in place of `~/.pi/agent`. If you already have a manual copy under your Pi extensions directory, keep only one copy active to avoid duplicating F8 and `/dictate`.

Setup uses `uv` to provision Python 3.12 if needed and install locked dependencies. It downloads the 2.57 GB model checkpoint; allow several GB of free disk space in total. Setup needs internet access, but no Cohere or Hugging Face account or key. The checkout holds `.venv/` and `.cache/` locally. If setup is interrupted, rerun it to reuse cached downloads. For a clean Python rebuild, remove `.venv/` from the package checkout and rerun setup (leave `.cache/` to reuse weights). Restart Pi or run `/reload`.

## Microphone and language

Allow the terminal app under macOS **System Settings → Privacy & Security → Microphone** when prompted. The default AVFoundation audio input is `none:default`. To list device names/indices or launch Pi with a particular input:

```sh
ffmpeg -hide_banner -f avfoundation -list_devices true -i ''
PI_DICTATION_AUDIO_DEVICE='Built-in Microphone' pi  # name or audio index, e.g. 0
```

Language detection defaults to `auto`. For short clips, set `PI_DICTATION_LANGUAGE=en` (or any of the model’s 14 language codes) before launching Pi.

## Model and checks

Uses [mlx-community/cohere-transcribe-2.0-8bit](https://huggingface.co/mlx-community/cohere-transcribe-2.0-8bit) at `062c60e1cbad7fdb2591235b569fb8ba6b709f8b`, an 8-bit Apple Silicon conversion of the **full 2.15B-parameter** [CohereLabs/cohere-transcribe-2.0](https://huggingface.co/CohereLabs/cohere-transcribe-2.0), not Nano and not unquantized. `mlx-audio` 0.6.11 produces a clean transcript without word timestamps. Inference uses only the local checkpoint; audio never goes to a service. Each dictation starts a fresh backend process, so Pi does not keep the model resident.

- `npm test` checks the dictation lifecycle with fake FFmpeg and Python processes on macOS (Node 22.18+, no npm install, microphone, or weights needed).
- After setup, `sh test/smoke.sh` checks the real model against speech synthesized by macOS `say` (Samantha). It does not open the microphone.
- GitHub Actions runs the fake-process tests and verifies the locked Python runtime without downloading the model.

## License

The extension code is [MIT-licensed](LICENSE). The model and dependencies retain their own licenses.
