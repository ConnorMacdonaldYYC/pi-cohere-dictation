#!/usr/bin/env node
const { writeFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const args = process.argv.slice(2);
const root = process.env.PI_DICTATION_TEST_ROOT;
const mode = process.env.PI_DICTATION_TEST_MODE;
const record = (name, value) => writeFileSync(join(root, name), JSON.stringify(value));

if (args.includes("avfoundation")) {
	const audio = args.at(-1);
	const flush = () => writeFileSync(audio, Buffer.alloc(mode === "no-audio" ? 78 : 512));
	if (mode === "recording-error") {
		record("capture.json", { args, audio, pid: process.pid });
		console.error("Microphone permission denied (test fixture)");
		process.exitCode = 1;
	} else if (mode === "capture-limit") {
		record("capture.json", { args, audio, pid: process.pid });
		flush();
	} else {
		process.stdin.on("data", (input) => {
			record("input.json", input.toString());
			if (mode === "no-flush") return;
			flush();
			process.stdin.pause();
		});
		if (mode === "no-flush") setInterval(() => {}, 1000);
		record("capture.json", { args, audio, pid: process.pid });
	}
} else {
	const audio = args[args.indexOf("--audio") + 1];
	const bytes = readFileSync(audio).length;
	if (mode === "transcribing") {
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
	record("backend.json", { args, audio, bytes, pid: process.pid });
}
