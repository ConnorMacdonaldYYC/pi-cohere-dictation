import { spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Chunker, wav } from "./audio.ts";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PYTHON = join(ROOT, ".venv", "bin", "python");
const BACKEND = join(ROOT, "transcribe.py");
const STATUS = "cohere-dictation";
const MAX_BACKLOG = 20;
const FLUSH_MS = 3_000;
const KILL_MS = 1_000;
const TRANSCRIPTION_MS = 90_000;

function runChild(command: string, args: string[], signal: AbortSignal, onAudio?: (data: Buffer) => void) {
	const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	let failure: Error | undefined;
	let flushRequested = false;
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;

	function terminate(message?: string) {
		if (message) failure ??= new Error(message);
		clearTimeout(flushTimer);
		if (killTimer !== undefined) return;
		child.kill("SIGTERM");
		killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_MS);
	}

	const abort = () => terminate();
	const done = new Promise<string>((resolve, reject) => {
		child.stdin.on("error", () => {}); // q can race an already closed FFmpeg.
		if (onAudio) child.stdout.on("data", onAudio);
		else child.stdout.setEncoding("utf8").on("data", (text: string) => {
			if (stdout.length + text.length <= 128_000) stdout += text;
			else terminate("Subprocess produced too much output.");
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr = (stderr + text).slice(-4096);
		});
		child.on("error", (error) => { failure ??= error; });
		if (onAudio) child.once("exit", (code) => {
			// A stop requested while stdout is still draining cannot explain an earlier exit.
			if (code === 0 && !flushRequested) failure ??= new Error("capture ended unexpectedly (exit code 0)");
		});
		child.once("close", (code, exitSignal) => {
			signal.removeEventListener("abort", abort);
			clearTimeout(flushTimer);
			clearTimeout(killTimer);
			if (failure) reject(failure);
			else if (code !== 0) reject(new Error(stderr.trim() || `Exit ${code ?? exitSignal}`));
			else resolve(stdout);
		});
	});
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();

	return {
		done,
		flushRecording() {
			if (signal.aborted || flushRequested) return;
			flushRequested = true;
			child.stdin.end("q\n");
			flushTimer = setTimeout(() => terminate("FFmpeg did not finish writing audio."), FLUSH_MS);
		},
	};
}

type Dictation = {
	listening: boolean;
	discardPartial?: boolean;
	abort: AbortController;
	flushRecording?: () => void;
	queue: Buffer[][];
	worker?: Promise<void>;
	done: Promise<void>;
};

function errorSummary(error: unknown) {
	return (error instanceof Error ? error.message : String(error))
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(-360);
}

async function transcribe(audio: string, language: string, signal: AbortSignal, onTimeout: () => void) {
	const backend = runChild(PYTHON, ["-I", "-B", BACKEND, "--audio", audio, "--language", language], signal);
	const timeout = setTimeout(onTimeout, TRANSCRIPTION_MS);
	try {
		const response = await backend.done;
		let result: unknown;
		try { result = JSON.parse(response); } catch { /* Invalid backend response. */ }
		if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string") {
			throw new Error("Invalid response from the local transcription backend.");
		}
		// Pi wraps the text in terminal bracketed-paste markers; omit terminal controls.
		return result.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim();
	} finally {
		clearTimeout(timeout);
	}
}

export default function cohereDictation(pi: ExtensionAPI) {
	let active: Dictation | undefined;
	let shuttingDown = false;

	function updateStatus(dictation: Dictation, ctx: ExtensionContext) {
		if (dictation.abort.signal.aborted) return;
		const state = dictation.listening ? "listening" : "not listening";
		const work = dictation.queue.length ? `transcribing locally (${dictation.queue.length} pending)…`
			: dictation.listening ? "F8 to stop" : "finishing audio…";
		const canceled = dictation.discardPartial ? " • partial chunk discarded" : "";
		ctx.ui.setStatus(STATUS, `Dictation: ${state}${canceled} • ${work}`);
	}

	function stopListening(dictation: Dictation, ctx: ExtensionContext) {
		dictation.listening = false;
		updateStatus(dictation, ctx);
		dictation.flushRecording?.();
	}

	function discardPending(dictation: Dictation) {
		dictation.listening = false;
		dictation.queue.length = 0;
		dictation.abort.abort();
	}

	async function runDictation(dictation: Dictation, ctx: ExtensionContext) {
		const { signal } = dictation.abort;
		let dir: string | undefined;
		try {
			await access(PYTHON).catch(() => {
				throw new Error(`Run ${join(ROOT, "setup.sh")} to install the local runtime and weights.`);
			});
			if (!dictation.listening) return;
			signal.throwIfAborted();
			dir = await mkdtemp(join(tmpdir(), "pi-cohere-dictation-"));
			if (!dictation.listening) return;
			signal.throwIfAborted();
			const audio = join(dir, "recording.wav");
			const device = process.env.PI_DICTATION_AUDIO_DEVICE?.trim() || "default";
			const language = process.env.PI_DICTATION_LANGUAGE?.trim() || "auto";
			let inserted = false;
			function failTranscription(error: unknown) {
				if (signal.aborted) return;
				discardPending(dictation);
				ctx.ui.setStatus(STATUS, "Dictation: not listening • discarding pending audio…");
				ctx.ui.notify(`Dictation: ${errorSummary(error)}`, "error");
			}
			async function drain() {
				try {
					while (dictation.queue.length && !signal.aborted) {
						await writeFile(audio, wav(dictation.queue[0]), { mode: 0o600 });
						signal.throwIfAborted();
						const text = await transcribe(audio, language, signal, () => {
							failTranscription("Local transcription timed out.");
						});
						try {
							await rm(audio, { force: true });
						} catch (error) {
							if (!signal.aborted) ctx.ui.notify(`Dictation: couldn't delete the recording at ${audio}: ${errorSummary(error)}`, "error");
						}
						signal.throwIfAborted();
						if (text) {
							ctx.ui.pasteToEditor((inserted ? " " : "") + text);
							inserted = true;
						} else ctx.ui.notify("Dictation: no speech was transcribed.", "info");
						dictation.queue.shift();
						updateStatus(dictation, ctx);
					}
				} catch (error) {
					failTranscription(error);
				} finally {
					dictation.worker = undefined;
				}
			}
			let acceptingAudio = true;
			const chunker = new Chunker((frames) => {
				// The head stays in the queue until its transcription completes.
				dictation.queue.push(frames);
				if (dictation.queue.length === MAX_BACKLOG) {
					acceptingAudio = false;
					ctx.ui.notify(`Dictation stopped listening: ${MAX_BACKLOG} chunks pending. Finishing the backlog.`, "warning");
					stopListening(dictation, ctx);
				} else updateStatus(dictation, ctx);
				dictation.worker ??= drain();
				return acceptingAudio;
			});
			const capture = runChild("ffmpeg", [
				"-hide_banner", "-loglevel", "error", "-nostats", "-stdin",
				"-f", "avfoundation", "-i", `none:${device}`, "-vn", "-ac", "1", "-ar", "16000",
				"-c:a", "pcm_s16le", "-flush_packets", "1", "-f", "s16le", "pipe:1",
			], signal, (data) => {
				if (acceptingAudio && !dictation.discardPartial && !signal.aborted) chunker.write(data);
			});
			dictation.flushRecording = capture.flushRecording;
			const captureFinished = await capture.done.then(() => true, (error) => {
				if (!signal.aborted) ctx.ui.notify(`Dictation: FFmpeg recording failed: ${errorSummary(error)}. Check ffmpeg, the audio device, and your terminal’s microphone permission.`, "error");
				return false;
			});
			dictation.flushRecording = undefined;
			dictation.listening = false;
			if (captureFinished && acceptingAudio && !dictation.discardPartial && !signal.aborted) chunker.finish();
			updateStatus(dictation, ctx);
		} catch (error) {
			if (!signal.aborted) ctx.ui.notify(`Dictation: ${errorSummary(error)}`, "error");
		} finally {
			dictation.listening = false;
			await dictation.worker;
			try {
				if (dir) await rm(dir, { recursive: true, force: true });
			} catch (error) {
				ctx.ui.notify(`Dictation: couldn't delete the recording at ${dir}: ${errorSummary(error)}`, "error");
			} finally {
				active = undefined;
				ctx.ui.setStatus(STATUS, undefined);
			}
		}
	}

	function toggle(ctx: ExtensionContext) {
		if (shuttingDown || ctx.mode !== "tui") return;
		if (active) {
			if (active.listening && !active.abort.signal.aborted) stopListening(active, ctx);
			else ctx.ui.notify("Dictation is busy finishing the previous session.", "info");
			return;
		}
		if (process.platform !== "darwin") {
			ctx.ui.notify("Dictation requires macOS and FFmpeg with AVFoundation.", "error");
			return;
		}
		const dictation: Dictation = { listening: true, abort: new AbortController(), queue: [], done: Promise.resolve() };
		active = dictation;
		updateStatus(dictation, ctx);
		dictation.done = runDictation(dictation, ctx);
	}

	pi.registerShortcut("f8", { description: "Start/stop local dictation", handler: async (ctx) => toggle(ctx) });
	pi.registerCommand("dictate", {
		description: "Start/stop local dictation; /dictate cancel discards only the partial chunk and finishes completed chunks",
		handler: async (args, ctx) => {
			if (shuttingDown || ctx.mode !== "tui") return;
			switch (args.trim()) {
				case "": toggle(ctx); break;
				case "cancel":
					if (active && !active.abort.signal.aborted) {
						active.discardPartial = true;
						stopListening(active, ctx);
					} else ctx.ui.notify("No dictation is active.", "info");
					break;
				default: ctx.ui.notify("Usage: /dictate [cancel]", "warning");
			}
		},
	});
	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		if (active) {
			discardPending(active);
			await active.done;
		}
	});
}
