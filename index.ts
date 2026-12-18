import { spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Chunker, PCM, wav } from "./audio.ts";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PYTHON = join(ROOT, ".venv", "bin", "python");
const BACKEND = join(ROOT, "transcribe.py");
const STATUS = "cohere-dictation";
const MAX_BACKLOG = 20;
const FLUSH_MS = 3_000;
const KILL_MS = 1_000;
const TRANSCRIPTION_MS = 90_000;

function runChild(command: string, args: string[], signal: AbortSignal, {
	onAudio, onFailure, onExit, onDrainTimeout,
}: { onAudio?: (data: Buffer) => void; onFailure?: (error: Error) => void; onExit?: () => void; onDrainTimeout?: () => void } = {}) {
	const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	let failure: Error | undefined;
	let flushRequested = false;
	let discardRequested = false;
	let exited = false;
	let disposeAfterExit = false;
	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;

	function fail(error: Error) {
		if (failure) return;
		failure = error;
		requestPipeDisposal();
		onFailure?.(error);
	}

	function markExited() {
		if (exited) return;
		exited = true;
		clearTimeout(killTimer);
		onExit?.();
	}

	function terminate(message?: string) {
		if (message) fail(new Error(message));
		clearTimeout(flushTimer);
		if (exited || killTimer !== undefined) return;
		child.kill("SIGTERM");
		killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_MS);
	}

	// Descendants can hold the pipes open after the direct child has exited.
	function disposeStreams() {
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
	}

	function requestPipeDisposal() {
		clearTimeout(flushTimer);
		if (disposeAfterExit) return;
		disposeAfterExit = true;
		if (exited || child.pid === undefined) disposeStreams();
	}

	function abort() {
		requestPipeDisposal();
		if (child.pid !== undefined) terminate();
	}
	const done = new Promise<string>((resolve, reject) => {
		child.stdin.on("error", () => {}); // q can race an already closed FFmpeg.
		if (onAudio) child.stdout.on("data", onAudio);
		else child.stdout.setEncoding("utf8").on("data", (text: string) => {
			if (failure || signal.aborted) return;
			if (stdout.length + text.length <= 128_000) stdout += text;
			else terminate("Subprocess produced too much output.");
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr = (stderr + text).slice(-4096);
		});
		child.on("error", fail);
		child.once("exit", (code, exitSignal) => {
			markExited();
			if (disposeAfterExit) disposeStreams();
			if (discardRequested) return;
			// stdout can still emit data after exit. Only a successful requested flush may admit PCM.
			if (code !== 0) fail(new Error(stderr.trim() || `Exit ${code ?? exitSignal}`));
			else if (onAudio && !flushRequested) fail(new Error("capture ended unexpectedly (exit code 0)"));
		});
		child.once("close", (code, exitSignal) => {
			signal.removeEventListener("abort", abort);
			clearTimeout(flushTimer);
			markExited();
			if (code !== 0 && !discardRequested) fail(new Error(stderr.trim() || `Exit ${code ?? exitSignal}`));
			if (failure) reject(failure);
			else resolve(stdout);
		});
	});
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();

	return {
		done,
		stopRecording(mode: "drain" | "discard") {
			// Cancel or saturation only terminates capture, not the transcription worker.
			// Discard may supersede a normal stop even after FFmpeg has exited.
			if (mode === "discard") {
				discardRequested = true;
				requestPipeDisposal();
				terminate();
				return;
			}
			if (signal.aborted || flushRequested || exited) return;
			flushRequested = true;
			child.stdin.end("q\n");
			flushTimer = setTimeout(() => {
				// Bound pipe draining even after a successful exit; keep PCM already received.
				if (exited) {
					onDrainTimeout?.();
					disposeStreams();
				} else terminate("FFmpeg did not finish writing audio.");
			}, FLUSH_MS);
		},
	};
}

type Dictation = {
	captureState: "listening" | "flushing" | "discarding" | "closed";
	canceled?: boolean;
	transcriptionFailed?: boolean;
	microphoneRunning?: boolean;
	abort: AbortController;
	stopRecording?: (mode: "drain" | "discard") => void;
	queue: Buffer[][];
	worker?: Promise<void>;
	done: Promise<void>;
};

function errorSummary(error: unknown) {
	return (error instanceof Error ? error.message : String(error))
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(-360);
}

async function transcribe(audio: string, language: string, signal: AbortSignal, onFailure: (error: Error) => void) {
	const backend = runChild(PYTHON, ["-I", "-B", BACKEND, "--audio", audio, "--language", language], signal, { onFailure });
	const timeout = setTimeout(() => onFailure(new Error("Local transcription timed out.")), TRANSCRIPTION_MS);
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
		if (shuttingDown || (dictation.abort.signal.aborted && !dictation.transcriptionFailed)) return;
		const listening = dictation.captureState === "listening";
		const state = listening ? "listening" : dictation.microphoneRunning ? "stopping microphone…" : "not listening";
		const work = dictation.transcriptionFailed ? "discarding pending audio…"
			: dictation.queue.length ? `transcribing locally (${dictation.queue.length} pending)…`
			: listening ? "F8 to stop" : "finishing audio…";
		const canceled = dictation.canceled && !dictation.transcriptionFailed ? " • partial chunk discarded" : "";
		ctx.ui.setStatus(STATUS, `Dictation: ${state}${canceled} • ${work}`);
	}

	function stopListening(dictation: Dictation, ctx: ExtensionContext, mode: "flushing" | "discarding") {
		if (dictation.captureState !== "closed") dictation.captureState = mode;
		updateStatus(dictation, ctx);
		dictation.stopRecording?.(mode === "flushing" ? "drain" : "discard");
	}

	function discardPending(dictation: Dictation) {
		if (dictation.captureState !== "closed") dictation.captureState = "discarding";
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
			if (dictation.captureState !== "listening") return;
			signal.throwIfAborted();
			dir = await mkdtemp(join(tmpdir(), "pi-cohere-dictation-"));
			if (dictation.captureState !== "listening") return;
			signal.throwIfAborted();
			const audio = join(dir, "recording.wav");
			const device = process.env.PI_DICTATION_AUDIO_DEVICE?.trim() || "default";
			const language = process.env.PI_DICTATION_LANGUAGE?.trim() || "auto";
			let inserted = false;
			function failTranscription(error: unknown) {
				if (signal.aborted) return;
				dictation.transcriptionFailed = true;
				discardPending(dictation);
				updateStatus(dictation, ctx);
				ctx.ui.notify(`Dictation: ${errorSummary(error)}`, "error");
			}
			async function drain() {
				try {
					while (dictation.queue.length && !signal.aborted) {
						await writeFile(audio, wav(dictation.queue[0]), { mode: 0o600 });
						signal.throwIfAborted();
						const text = await transcribe(audio, language, signal, failTranscription);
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
			const acceptingAudio = () => dictation.captureState === "listening" || dictation.captureState === "flushing";
			const chunker = new Chunker((frames) => {
				// The head stays in the queue until its transcription completes.
				dictation.queue.push(frames);
				if (dictation.queue.length === MAX_BACKLOG) {
					ctx.ui.notify(`Dictation backlog full (${MAX_BACKLOG} chunks pending). Finishing completed chunks only.`, "warning");
					stopListening(dictation, ctx, "discarding");
				} else updateStatus(dictation, ctx);
				dictation.worker ??= drain();
				return acceptingAudio();
			});
			const capture = runChild("ffmpeg", [
				"-hide_banner", "-loglevel", "error", "-nostats", "-stdin",
				"-f", "avfoundation", "-i", `none:${device}`, "-vn", "-ac", String(PCM.channels), "-ar", String(PCM.sampleRate),
				"-c:a", `pcm_${PCM.rawFormat}`, "-flush_packets", "1", "-f", PCM.rawFormat, "pipe:1",
			], signal, {
				onAudio: (data) => { if (acceptingAudio()) chunker.write(data); },
				onDrainTimeout: () => ctx.ui.notify("Dictation: audio drain timed out; the final chunk may be truncated.", "warning"),
				onExit: () => {
					dictation.microphoneRunning = false;
					if (dictation.captureState !== "listening") updateStatus(dictation, ctx);
				},
				onFailure: (error) => {
					if (signal.aborted) return;
					dictation.captureState = "discarding";
					updateStatus(dictation, ctx);
					ctx.ui.notify(`Dictation: FFmpeg capture failed: ${errorSummary(error)}. Check ffmpeg, the audio device, and your terminal’s microphone permission.`, "error");
				},
			});
			dictation.microphoneRunning = true;
			dictation.stopRecording = capture.stopRecording;
			const captureFinished = await capture.done.then(() => true, () => false);
			dictation.stopRecording = undefined;
			if (captureFinished && acceptingAudio()) chunker.finish();
			dictation.captureState = "closed";
			if (!signal.aborted) updateStatus(dictation, ctx);
		} catch (error) {
			if (!signal.aborted) ctx.ui.notify(`Dictation: ${errorSummary(error)}`, "error");
		} finally {
			dictation.captureState = "closed";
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
			if (active.captureState === "listening") stopListening(active, ctx, "flushing");
			else ctx.ui.notify("Dictation is busy finishing the previous session.", "info");
			return;
		}
		if (process.platform !== "darwin") {
			ctx.ui.notify("Dictation requires macOS and FFmpeg with AVFoundation.", "error");
			return;
		}
		const dictation: Dictation = { captureState: "listening", abort: new AbortController(), queue: [], done: Promise.resolve() };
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
						active.canceled = true;
						stopListening(active, ctx, "discarding");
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
