import { spawn } from "node:child_process";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PYTHON = join(ROOT, ".venv", "bin", "python");
const BACKEND = join(ROOT, "transcribe.py");
const STATUS = "cohere-dictation";
const MAX_RECORDING_SECONDS = 60;
const FLUSH_MS = 3_000;
const KILL_MS = 1_000;
const TRANSCRIPTION_MS = 90_000;

function runChild(command: string, args: string[], signal: AbortSignal) {
	const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	let failure: Error | undefined;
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
		child.stdout.setEncoding("utf8").on("data", (text: string) => {
			if (stdout.length + text.length <= 128_000) stdout += text;
			else terminate("Subprocess produced too much output.");
		});
		child.stderr.setEncoding("utf8").on("data", (text: string) => {
			stderr = (stderr + text).slice(-4096);
		});
		child.on("error", (error) => { failure ??= error; });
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
		terminate,
		flushRecording() {
			if (signal.aborted || flushTimer !== undefined) return;
			child.stdin.end("q\n");
			flushTimer = setTimeout(() => terminate("FFmpeg did not finish writing audio."), FLUSH_MS);
		},
	};
}

type Dictation = {
	phase: "recording" | "finishing" | "transcribing" | "cancelling";
	abort: AbortController;
	flushRecording?: () => void;
	done: Promise<void>;
};

function errorSummary(error: unknown) {
	return (error instanceof Error ? error.message : String(error))
		.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(-360);
}

export default function cohereDictation(pi: ExtensionAPI) {
	let active: Dictation | undefined;
	let shuttingDown = false;

	function finishRecording(dictation: Dictation, ctx: ExtensionContext) {
		if (dictation.phase !== "recording") return;
		dictation.phase = "finishing";
		ctx.ui.setStatus(STATUS, "Dictation: finishing recording…");
		dictation.flushRecording?.();
	}

	async function runDictation(dictation: Dictation, ctx: ExtensionContext) {
		const { signal } = dictation.abort;
		let dir: string | undefined;
		try {
			await access(PYTHON).catch(() => {
				throw new Error(`Run ${join(ROOT, "setup.sh")} to install the local runtime and weights.`);
			});
			signal.throwIfAborted();
			dir = await mkdtemp(join(tmpdir(), "pi-cohere-dictation-"));
			signal.throwIfAborted();
			const audio = join(dir, "recording.wav");
			const device = process.env.PI_DICTATION_AUDIO_DEVICE?.trim() || "default";
			const capture = runChild("ffmpeg", [
				"-hide_banner", "-loglevel", "error", "-nostats", "-n", "-stdin",
				"-f", "avfoundation", "-i", `none:${device}`, "-vn", "-ac", "1", "-ar", "16000",
				"-c:a", "pcm_s16le", "-t", String(MAX_RECORDING_SECONDS), "-f", "wav", audio,
			], signal);
			dictation.flushRecording = capture.flushRecording;
			if (dictation.phase === "finishing") capture.flushRecording();
			const recordingTimer = setTimeout(() => finishRecording(dictation, ctx), MAX_RECORDING_SECONDS * 1000);
			try {
				await capture.done;
			} catch (error) {
				throw new Error(`FFmpeg recording failed: ${errorSummary(error)}. Check ffmpeg, the audio device, and your terminal’s microphone permission.`);
			} finally {
				clearTimeout(recordingTimer);
				dictation.flushRecording = undefined;
			}
			signal.throwIfAborted();
			const { size } = await stat(audio);
			signal.throwIfAborted();
			if (size <= 128) {
				ctx.ui.notify("Dictation: no audio was recorded.", "warning");
				return;
			}
			dictation.phase = "transcribing";
			ctx.ui.setStatus(STATUS, "Dictation: transcribing locally…");
			const language = process.env.PI_DICTATION_LANGUAGE?.trim() || "auto";
			const backend = runChild(PYTHON, ["-I", "-B", BACKEND, "--audio", audio, "--language", language], signal);
			const timeout = setTimeout(() => backend.terminate("Local transcription timed out."), TRANSCRIPTION_MS);
			let text: string;
			try {
				const response = await backend.done;
				let result: unknown;
				try { result = JSON.parse(response); } catch { /* Invalid backend response. */ }
				if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string") {
					throw new Error("Invalid response from the local transcription backend.");
				}
				// Pi wraps the text in terminal bracketed-paste markers; omit terminal controls.
				text = result.text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim();
			} finally {
				clearTimeout(timeout);
			}
			signal.throwIfAborted();
			if (text) ctx.ui.pasteToEditor(text);
			else ctx.ui.notify("Dictation: no speech was transcribed.", "info");
		} catch (error) {
			if (!signal.aborted) ctx.ui.notify(`Dictation: ${errorSummary(error)}`, "error");
		} finally {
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
			if (active.phase === "recording") finishRecording(active, ctx);
			else ctx.ui.notify("Dictation is busy. Use /dictate cancel to discard it.", "info");
			return;
		}
		if (process.platform !== "darwin") {
			ctx.ui.notify("Dictation requires macOS and FFmpeg with AVFoundation.", "error");
			return;
		}
		const dictation: Dictation = { phase: "recording", abort: new AbortController(), done: Promise.resolve() };
		active = dictation;
		ctx.ui.setStatus(STATUS, "Dictation: recording • F8 to stop");
		dictation.done = runDictation(dictation, ctx);
	}

	pi.registerShortcut("f8", { description: "Start/stop local dictation", handler: async (ctx) => toggle(ctx) });
	pi.registerCommand("dictate", {
		description: "Start/stop local dictation or /dictate cancel to discard it",
		handler: async (args, ctx) => {
			if (shuttingDown || ctx.mode !== "tui") return;
			switch (args.trim()) {
				case "": toggle(ctx); break;
				case "cancel":
					if (active) {
						active.phase = "cancelling";
						ctx.ui.setStatus(STATUS, "Dictation: discarding…");
						active.abort.abort();
					} else ctx.ui.notify("No dictation is active.", "info");
					break;
				default: ctx.ui.notify("Usage: /dictate [cancel]", "warning");
			}
		},
	});
	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		active?.abort.abort();
		await active?.done;
	});
}
