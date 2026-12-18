#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { existsSync, statSync, writeFileSync, readFileSync, unlinkSync } = require("node:fs");
const { dirname, join } = require("node:path");

const args = process.argv.slice(2);
const root = process.env.PI_DICTATION_TEST_ROOT;
const mode = process.env.PI_DICTATION_TEST_MODE;
const scripted = mode === "scripted" || mode === "scripted-late";
const record = (name, value) => writeFileSync(join(root, name), JSON.stringify(value));

// A descendant can keep the stdout pipe open after the direct child has exited.
// A watchdog prevents a failed test from leaving the helper alive indefinitely.
if (args[0] === "--hold-stdout") {
	const name = args[1];
	let wrote = false;
	process.stdout.on("error", () => {}); // The parent can discard its end of the pipe before a late write.
	record(`${name}-held.json`, true);
	const deadline = Date.now() + 15_000;
	const poll = setInterval(() => {
		const file = join(root, `${name}-late`);
		if (!wrote && existsSync(file)) {
			wrote = true;
			process.stdout.write(readFileSync(file), (error) => record(`${name}-late.json`, { written: !error }));
		}
		if (existsSync(join(root, `${name}-release`))) {
			record(`${name}-released.json`, true);
			clearInterval(poll);
		} else if (Date.now() >= deadline) clearInterval(poll);
	}, 5);
	return;
}

const holdStdout = (name) => spawn(process.execPath, [__filename, "--hold-stdout", name], {
	stdio: ["ignore", "inherit", "ignore"],
}).unref();

if (args.includes("avfoundation")) {
	const flush = () => {
		const speech = Buffer.alloc(3358);
		for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(4000, i);
		process.stdout.write(mode === "no-audio" ? Buffer.alloc(3200) : speech);
		if (mode === "flush-phrase") process.stdout.write(Buffer.alloc(16000));
	};
	if (mode === "continuous") {
		const speech = Buffer.alloc(3200);
		for (let i = 0; i < speech.length; i += 2) speech.writeInt16LE(4000, i);
		process.stdout.write(Buffer.concat([speech, Buffer.alloc(12800)]));
	}
	if (mode === "recording-error") {
		record("capture.json", { args, pid: process.pid });
		console.error("Microphone permission denied (test fixture)");
		process.exitCode = 1;
	} else {
		const cursor = join(root, "next-pcm.json");
		let next = existsSync(cursor) ? JSON.parse(readFileSync(cursor, "utf8")) : 0;
		const poll = scripted ? setInterval(() => {
			const file = join(root, `pcm-${next}`);
			if (existsSync(file)) {
				record("next-pcm.json", ++next);
				process.stdout.write(readFileSync(file));
			}
			const failed = existsSync(join(root, "capture-error"));
			const splitExit = existsSync(join(root, "capture-split-exit"));
			if (failed || splitExit || existsSync(join(root, "capture-eof"))) {
				clearInterval(poll);
				process.stdin.pause();
				if (splitExit) {
					unlinkSync(join(root, "capture-split-exit"));
					holdStdout("capture");
				}
				if (failed) {
					console.error("Audio device disconnected (test fixture)");
					process.exitCode = 1;
				}
			}
		}, 5) : undefined;
		const maybeHoldStdout = () => {
			const holdOnStop = join(root, "capture-hold-on-stop");
			if (existsSync(holdOnStop)) {
				unlinkSync(holdOnStop);
				holdStdout("capture");
			}
		};
		process.stdin.on("data", (input) => {
			record("input.json", input.toString());
			if (mode === "no-flush") return;
			clearInterval(poll);
			if (mode !== "continuous" && !scripted) flush();
			maybeHoldStdout();
			process.stdin.pause();
		});
		if (mode === "no-flush") setInterval(() => {}, 1000);
		if (mode === "flush-phrase") process.on("SIGTERM", () => {
			process.stdin.pause();
			flush();
		});
		if (scripted) process.on("SIGTERM", () => {
			clearInterval(poll);
			process.stdin.pause();
			maybeHoldStdout();
			// Simulate an intentional FFmpeg signal exit; it need not have code 0.
			process.exitCode = 255;
			if (existsSync(join(root, "capture-hold-on-term"))) {
				const wait = setInterval(() => {
					if (existsSync(join(root, "capture-release-term"))) clearInterval(wait);
				}, 5);
			}
			// Close a partial phrase after shutdown has already requested termination.
			if (mode === "scripted-late") process.stdout.write(Buffer.alloc(12800), () => record("late-audio.json", true));
			record("capture-term.json", true);
		});
		record("capture.json", { args, pid: process.pid });
	}
} else {
	const audio = args[args.indexOf("--audio") + 1];
	const wav = readFileSync(audio);
	const bytes = wav.length;
	const dirMode = statSync(dirname(audio)).mode & 0o777;
	if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE" ||
		wav.readUInt16LE(22) !== 1 || wav.readUInt32LE(24) !== 16000 || wav.readUInt16LE(34) !== 16 ||
		wav.readUInt32LE(40) !== bytes - 44) throw new Error("Expected 16 kHz mono PCM WAV");
	if (scripted) {
		let index = 0;
		while (existsSync(join(root, `chunk-${index}.json`))) index++;
		if (mode === "scripted-late") process.on("SIGTERM", () => record(`backend-term-${index}.json`, true));
		let first = -1;
		let last = -1;
		let voiced = 0;
		for (let offset = 44; offset < bytes; offset += 2) {
			if (wav.readInt16LE(offset) === 0) continue;
			const sample = (offset - 44) / 2;
			if (first < 0) first = sample;
			last = sample;
			voiced++;
		}
		record(`chunk-${index}.json`, { samples: (bytes - 44) / 2, first, last, voiced, audio, pid: process.pid });
		const wait = setInterval(() => {
			const reply = join(root, `reply-${index}.json`);
			const error = join(root, `backend-error-${index}`);
			if (existsSync(join(root, `backend-overflow-${index}`))) {
				holdStdout(`backend-${index}`);
				process.stdout.write("x".repeat(128_001));
			} else if (existsSync(join(root, `backend-split-exit-${index}`))) {
				holdStdout(`backend-${index}`);
			} else if (existsSync(error)) {
				console.error(readFileSync(error, "utf8"));
				process.exitCode = 1;
			} else if (existsSync(reply)) {
				const text = readFileSync(reply, "utf8");
				if (mode === "scripted-late") {
					process.stdout.write(`${text}\n`, () => record(`backend-output-${index}.json`, true));
				} else console.log(text);
			} else return;
			clearInterval(wait);
		}, 5);
	} else if (mode === "transcribing") {
		process.on("SIGTERM", () => {});
		setInterval(() => {}, 1000);
	} else if (mode === "backend-error") {
		console.error("Model not cached. Run ./setup.sh");
		process.exitCode = 1;
	} else if (mode === "bad-response") {
		console.log("not JSON");
	} else {
		console.log(JSON.stringify({ text: "\x00 add dictated words\x1b\r\n" }));
	}
	record("backend.json", { args, audio, bytes, dirMode, pid: process.pid });
}
