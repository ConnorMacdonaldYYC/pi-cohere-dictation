# Glossary

- **Dictation**: A session of microphone capture and local transcription, started and stopped with F8 or `/dictate`; it can produce multiple **transcripts**.
- **Capture**: The continuous stream of microphone audio from FFmpeg using AVFoundation.
- **Chunk**: A portion of captured speech, split by a pause or the phrase duration limit. Each chunk becomes a temporary WAV for local, offline transcription.
- **Backlog**: The completed chunks waiting for transcription or being transcribed. At 20 chunks, capture stops and the backlog finishes.
- **Transcript**: Text produced by the local backend for a chunk and pasted into the Pi editor without submitting it.
