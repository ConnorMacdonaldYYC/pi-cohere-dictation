import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function until(check, timeout = 10000) {
	const end = performance.now() + timeout;
	while (!(await check())) {
		assert.ok(performance.now() < end, "Timed out waiting for dictation");
		await sleep(10);
	}
}

async function waitForExit(pid) {
	await until(() => {
		try { process.kill(pid, 0); } catch (error) {
			if (error.code === "ESRCH") return true;
			throw error;
		}
		return false;
	});
}

async function shutdownWhileOutputIsHeld(f) {
	const deadline = new AbortController();
	const stop = async () => {
		await f.shutdown();
		assert.equal(f.status.at(-1), undefined);
		assert.deepEqual(await f.audioDirectories(), []);
	};
	try {
		await Promise.race([
			Promise.all([stop(), stop()]).then(stop),
			sleep(3000, undefined, { signal: deadline.signal }).then(() => assert.fail("Shutdown waited for inherited stdout to close")),
		]);
	} finally {
		deadline.abort();
	}
}

function pcm(milliseconds, amplitude = 0) {
	const data = Buffer.alloc(milliseconds * 32);
	for (let offset = 0; offset < data.length; offset += 2) data.writeInt16LE(amplitude, offset);
	return data;
}

async function fixture(t, testMode) {
	const root = await mkdtemp(join(tmpdir(), "pi-cohere-test-"));
	const bin = join(root, "bin");
	const scratch = join(root, "scratch");
	const python = join(root, ".venv", "bin", "python");
	const env = {
		PATH: bin, // Never expose the real ffmpeg to an automated test.
		TMPDIR: scratch,
		PI_DICTATION_TEST_ROOT: root,
		PI_DICTATION_TEST_MODE: testMode,
		PI_DICTATION_AUDIO_DEVICE: "",
		PI_DICTATION_LANGUAGE: "",
	};
	const original = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	const shortcuts = new Map();
	const commands = new Map();
	const events = new Map();
	const draft = { text: "before  after", cursor: "before ".length };
	const status = [];
	const notifications = [];
	const pastes = [];
	t.after(async () => {
		await events.get("session_shutdown")?.();
		for (const [key, value] of Object.entries(original)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(root, { recursive: true, force: true });
	});
	await mkdir(bin);
	await mkdir(scratch);
	await mkdir(dirname(python), { recursive: true });
	const fake = join(root, "fake-child.cjs");
	await copyFile(new URL("./fake-child.cjs", import.meta.url), fake);
	await chmod(fake, 0o700);
	await symlink(process.execPath, join(bin, "node"));
	await symlink(fake, join(bin, "ffmpeg"));
	await symlink(fake, python);
	const entry = join(root, "index.ts");
	await copyFile(new URL("../index.ts", import.meta.url), entry);
	await copyFile(new URL("../audio.ts", import.meta.url), join(root, "audio.ts"));
	Object.assign(process.env, env);
	const { default: register } = await import(pathToFileURL(entry).href);
	register({
		registerShortcut: (key, options) => shortcuts.set(key, options.handler),
		registerCommand: (key, options) => commands.set(key, options),
		on: (name, handler) => events.set(name, handler),
		sendMessage: () => assert.fail("Dictation must not send a message"),
		sendUserMessage: () => assert.fail("Dictation must not send a user message"),
		appendEntry: () => assert.fail("Dictation must not write session entries"),
	});
	const ctx = {
		mode: "tui",
		ui: {
			setStatus: (_key, value) => status.push(value),
			notify: (message, level) => notifications.push({ message, level }),
			pasteToEditor: (text) => {
				pastes.push(text);
				draft.text = draft.text.slice(0, draft.cursor) + text + draft.text.slice(draft.cursor);
			},
		},
	};
	const output = async (name) => JSON.parse(await readFile(join(root, `${name}.json`), "utf8"));
	const waitForOutput = async (name) => {
		let result;
		await until(async () => {
			try { result = await output(name); } catch (error) {
				if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
			}
			return result;
		});
		return result;
	};
	let next = 0;
	const publish = async (name, value) => {
		const path = join(root, name);
		await writeFile(`${path}.tmp`, value);
		await rename(`${path}.tmp`, path);
	};
	return {
		ctx, draft, status, notifications, pastes,
		feed: (...pieces) => publish(`pcm-${next++}`, Buffer.concat(pieces)),
		reply: (index, text) => publish(`reply-${index}.json`, JSON.stringify({ text })),
		failCapture: () => publish("capture-error", ""),
		endCapture: () => publish("capture-eof", ""),
		splitCaptureExit: () => publish("capture-split-exit", ""),
		holdCaptureOnStop: () => publish("capture-hold-on-stop", ""),
		holdCaptureOnTerm: () => publish("capture-hold-on-term", ""),
		releaseCaptureOnTerm: () => publish("capture-release-term", ""),
		lateOutput: (name, data) => publish(`${name}-late`, data),
		releaseOutput: async (name) => {
			await publish(`${name}-release`, "");
			// If the holder started, wait for it to see the release before deleting the fixture.
			try { await output(`${name}-held`); } catch (error) {
				if (error.code === "ENOENT") return;
				throw error;
			}
			await waitForOutput(`${name}-released`);
		},
		failBackend: (index) => publish(`backend-error-${index}`, "Model unavailable (test fixture)"),
		overflowBackend: (index) => publish(`backend-overflow-${index}`, ""),
		splitBackendExit: (index) => publish(`backend-split-exit-${index}`, ""),
		f8: () => shortcuts.get("f8")(ctx),
		command: (args) => commands.get("dictate").handler(args, ctx),
		commandHelp: commands.get("dictate").description,
		shutdown: () => events.get("session_shutdown")(),
		python, waitForOutput, output,
		audioDirectories: () => readdir(scratch),
		finished: async () => {
			await until(() => status.length > 0 && status.at(-1) === undefined);
			assert.deepEqual(await readdir(scratch), []);
		},
	};
}

test("F8 stops capture and transcribes the final partial phrase, including samples flushed on stop", async (t) => {
	const f = await fixture(t, "success");
	await f.f8();
	assert.match(f.status.at(-1), /listening/);
	const capture = await f.waitForOutput("capture");
	assert.equal(capture.args[capture.args.indexOf("-i") + 1], "none:default");
	assert.ok(!capture.args.includes("-t"));
	assert.equal(capture.args[capture.args.indexOf("-ac") + 1], "1");
	assert.equal(capture.args[capture.args.indexOf("-ar") + 1], "16000");
	assert.equal(capture.args[capture.args.indexOf("-c:a") + 1], "pcm_s16le");
	assert.deepEqual(capture.args.slice(-3), ["-f", "s16le", "pipe:1"]);
	assert.deepEqual(f.pastes, []);
	await f.f8();
	await f.finished();
	assert.equal(await f.output("input"), "q\n");
	const backend = await f.output("backend");
	assert.equal(backend.dirMode, 0o700);
	assert.equal(backend.bytes, 3402);
	assert.equal(backend.args.at(-1), "auto");
	assert.ok(f.status.some((value) => value?.includes("transcribing locally")));
	assert.deepEqual(f.pastes, ["add dictated words"]);
	assert.equal(f.draft.text, "before add dictated words after");
	assert.deepEqual(f.notifications, []);
});

test("/dictate toggles and uses the environment overrides", async (t) => {
	const f = await fixture(t, "success");
	process.env.PI_DICTATION_AUDIO_DEVICE = "Built-in Microphone";
	process.env.PI_DICTATION_LANGUAGE = "en";
	await f.command("");
	const { args } = await f.waitForOutput("capture");
	await f.command("");
	await f.finished();
	assert.equal(args[args.indexOf("-i") + 1], "none:Built-in Microphone");
	assert.equal((await f.output("backend")).args.at(-1), "en");
	assert.deepEqual(f.pastes, ["add dictated words"]);
});

test("a phrase is inserted after a pause while the microphone keeps listening", async (t) => {
	const f = await fixture(t, "continuous");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	await until(() => f.pastes.length === 1);
	assert.deepEqual(f.pastes, ["add dictated words"]);
	assert.ok(f.status.at(-1)?.includes("listening"));
	await assert.rejects(readFile((await f.output("backend")).audio), { code: "ENOENT" });
	assert.doesNotThrow(() => process.kill(pid, 0));
	await f.f8();
	await f.finished();
	assert.equal(await f.output("input"), "q\n");
	assert.deepEqual(f.pastes, ["add dictated words"]);
});

test("speech resuming before 400 ms stays together; exactly 400 ms ends it with modest padding", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(1000), pcm(100, 4000), pcm(399), pcm(101, 4000), pcm(400));
	const { first, last, voiced, samples } = await f.waitForOutput("chunk-0");
	assert.deepEqual({ first, last, voiced, samples }, {
		first: 1600, last: 11199, voiced: 3216, samples: 12800,
	});
	await f.reply(0, "kept together");
	await f.feed(pcm(2000));
	await f.f8();
	await f.finished();
	assert.deepEqual(f.pastes, ["kept together"]);
});

test("sustained silence stays idle while listening and quiet speech can resume capture", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(2000), pcm(200, 499));
	await f.waitForOutput("next-pcm");
	await sleep(100);
	assert.match(f.status.at(-1), /listening/);
	await assert.rejects(f.output("chunk-0"), { code: "ENOENT" });
	await f.feed(pcm(100, 600), pcm(400));
	assert.deepEqual(await f.waitForOutput("chunk-0").then(({ samples, voiced }) => ({ samples, voiced })), { samples: 4800, voiced: 3200 });
	await f.reply(0, "quiet speech");
	await f.f8();
	await f.finished();
	assert.deepEqual(f.pastes, ["quiet speech"]);
});

test("pause and phrase limits work when speech starts between 20 ms frames", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(101, 4000), pcm(400), pcm(100, 4000));
	assert.equal((await f.waitForOutput("chunk-0")).voiced, 1616);
	await f.reply(0, "first");
	await f.f8();
	assert.equal((await f.waitForOutput("chunk-1")).voiced, 1600);
	await f.reply(1, "second");
	await f.finished();
});

test("the phrase limit excludes leading silence between 20 ms boundaries", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(19), pcm(14981, 4000));
	await f.feed(pcm(18, 4000));
	await f.waitForOutput("next-pcm");
	await sleep(100);
	await assert.rejects(f.output("chunk-0"), { code: "ENOENT" });
	await f.feed(pcm(1, 4000));
	assert.equal((await f.waitForOutput("chunk-0")).voiced, 240000);
	await f.reply(0, "at the cap");
	await f.f8();
	await f.finished();
});

test("15 seconds of speech splits exactly, overlapping a little audio without emitting padding alone", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const sustained = pcm(15000, 4000);
	await f.feed(sustained.subarray(0, -31)); // Split stdout mid-sample.
	await f.feed(sustained.subarray(-31));
	assert.equal((await f.waitForOutput("chunk-0")).samples, 240000);
	await f.reply(0, "first");
	await f.feed(pcm(15000, 6000));
	const second = await f.waitForOutput("chunk-1");
	assert.equal(second.samples, 241600);
	assert.equal(second.voiced, 241600);
	await f.reply(1, "second");
	await f.feed(pcm(400));
	await f.f8();
	await f.finished();
	assert.deepEqual(f.pastes, ["first", " second"]);
	await assert.rejects(f.output("chunk-2"), { code: "ENOENT" });
});

test("the 15-second elapsed phrase cap and 400 ms pause end chunks at whichever comes first", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	// Exactly 15 seconds from speech onset, including a hesitation and 380 ms of trailing silence.
	await f.feed(pcm(500), pcm(7300, 4000), pcm(120), pcm(7200, 4000), pcm(380));
	const capped = await f.waitForOutput("chunk-0");
	assert.equal(capped.voiced, 232000);
	assert.equal(capped.samples, 237120);
	await f.reply(0, "duration wins");
	// The next pause reaches 400 ms at 14.98 seconds; do not wait for the cap.
	await f.feed(pcm(14580, 6000), pcm(400));
	const paused = await f.waitForOutput("chunk-1");
	assert.equal(paused.voiced, 233280);
	assert.equal(paused.samples, 236480);
	await f.reply(1, "pause wins");
	await f.f8();
	await f.finished();
	assert.deepEqual(f.pastes, ["duration wins", " pause wins"]);
});

test("slow transcription doesn't stop capture; only nonempty results count for spacing at the current cursor", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const capture = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400));
	await f.waitForOutput("chunk-0");
	assert.match(f.status.at(-1), /listening.*transcribing/);
	await f.feed(pcm(200, 4000), pcm(400), pcm(300, 4000), pcm(400), pcm(80, 4000));
	assert.doesNotThrow(() => process.kill(capture.pid, 0));
	await f.reply(0, " \x1b ");
	assert.equal((await f.waitForOutput("chunk-1")).voiced, 3200);
	await f.reply(1, "\x00first\x1b\r\n");
	await f.waitForOutput("chunk-2");
	assert.deepEqual(f.pastes, ["first"]);
	await f.f8();
	await f.waitForOutput("input");
	await f.f8();
	assert.ok(f.notifications.some(({ message }) => /busy/.test(message)));
	f.draft.cursor = f.draft.text.length;
	await f.reply(2, "second");
	assert.equal((await f.waitForOutput("chunk-3")).voiced, 1280);
	f.draft.cursor = 0;
	await f.reply(3, "last");
	await f.finished();
	assert.deepEqual(f.pastes, ["first", " second", " last"]);
	assert.equal(f.draft.text, " lastbefore first after second");
});

test("backlog stops capture at exactly 20 completed chunks including the blocked backend", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400));
	await f.waitForOutput("chunk-0");
	await f.holdCaptureOnTerm();
	const phrase = Buffer.concat([pcm(100, 4000), pcm(400)]);
	await f.feed(...Array(21).fill(phrase), pcm(200, 4000));
	await f.waitForOutput("capture-term");
	assert.deepEqual(f.notifications, [{
		message: "Dictation backlog full (20 chunks pending). Finishing completed chunks only.", level: "warning",
	}]);
	assert.match(f.status.at(-1), /stopping microphone.*20 pending/);
	assert.doesNotThrow(() => process.kill(pid, 0));
	await assert.rejects(f.output("input"), { code: "ENOENT" });
	// Never release SIGTERM: escalation must stop capture without touching the backend.
	await until(() => f.status.at(-1)?.includes("not listening"), 3000);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	await f.command("");
	assert.ok(f.notifications.some(({ message }) => /busy/.test(message)));
	for (let index = 0; index < 20; index++) {
		assert.equal((await f.waitForOutput(`chunk-${index}`)).voiced, 1600);
		await f.reply(index, `chunk ${index + 1}`);
	}
	await f.finished();
	assert.equal(f.pastes.length, 20);
	assert.equal(f.pastes.at(-1), " chunk 20");
	assert.ok(!f.notifications.some(({ level }) => level === "error"));
	await assert.rejects(f.output("chunk-20"), { code: "ENOENT" });
});

test("non-TUI handlers never start capture or touch the UI", async (t) => {
	const f = await fixture(t, "success");
	for (const mode of ["rpc", "print"]) {
		f.ctx.mode = mode;
		await f.f8();
		await f.command("");
		await f.command("cancel");
	}
	assert.deepEqual(f.status, []);
	assert.deepEqual(f.notifications, []);
	await assert.rejects(f.output("capture"), { code: "ENOENT" });
});

test("cancel ignores audio flushed after stopping capture and cleans up without transcription", async (t) => {
	const f = await fixture(t, "flush-phrase");
	await f.command("");
	const { pid } = await f.waitForOutput("capture");
	await f.command("cancel");
	await f.finished();
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	await assert.rejects(f.output("backend"), { code: "ENOENT" });
	assert.deepEqual(f.pastes, []);
	assert.deepEqual(f.notifications, []);
});

test("a missing Python runtime points to setup.sh and never starts FFmpeg", async (t) => {
	const f = await fixture(t, "success");
	await rm(f.python);
	await f.f8();
	await f.finished();
	await assert.rejects(f.output("capture"), { code: "ENOENT" });
	assert.deepEqual(f.pastes, []);
	assert.equal(f.notifications.length, 1);
	assert.equal(f.notifications[0].level, "error");
	assert.match(f.notifications[0].message, /Run .*setup\.sh/);
});

test("cancel discards only the partial chunk and finishes in-flight and queued chunks in order", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const capture = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400));
	await f.waitForOutput("chunk-0");
	await f.reply(0, "already inserted");
	await until(() => f.pastes.length === 1);
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	const backend = await f.waitForOutput("chunk-1");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	const originalDraft = f.draft.text;
	await f.holdCaptureOnTerm();
	await f.command("cancel");
	assert.match(f.status.at(-1), /stopping microphone.*partial chunk discarded.*2 pending/);
	assert.match(f.commandHelp, /discard.*partial chunk/);
	await f.waitForOutput("capture-term");
	assert.doesNotThrow(() => process.kill(capture.pid, 0));
	assert.match(f.status.at(-1), /stopping microphone/);
	await assert.rejects(f.output("input"), { code: "ENOENT" });
	await f.releaseCaptureOnTerm();
	await until(() => f.status.at(-1)?.includes("not listening"));
	assert.throws(() => process.kill(capture.pid, 0), { code: "ESRCH" });
	assert.deepEqual(f.notifications, []);
	assert.equal(f.draft.text, originalDraft);
	assert.doesNotThrow(() => process.kill(backend.pid, 0));
	await f.f8();
	assert.match(f.notifications[0].message, /Dictation is busy/);
	f.draft.cursor += "already inserted".length;
	await f.reply(1, "in flight");
	assert.equal((await f.waitForOutput("chunk-2")).voiced, 3200);
	f.draft.cursor += " in flight".length;
	await f.reply(2, "queued");
	await f.finished();
	assert.deepEqual(f.pastes, ["already inserted", " in flight", " queued"]);
	assert.equal(f.draft.text, "before already inserted in flight queued after");
	assert.throws(() => process.kill(capture.pid, 0), { code: "ESRCH" });
	await assert.rejects(f.output("chunk-3"), { code: "ENOENT" });
});

test("cancel drains completed chunks and allows restart before inherited stdout closes", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	try {
		await f.holdCaptureOnStop();
		await f.command("cancel");
		await f.waitForOutput("capture-held");
		await f.lateOutput("capture", pcm(400));
		await f.waitForOutput("capture-late");
		await f.reply(0, "first");
		assert.equal((await f.waitForOutput("chunk-1")).voiced, 3200);
		await f.reply(1, "second");
		await f.reply(2, "unwanted partial");
		await f.finished();
		assert.deepEqual(f.pastes, ["first", " second"]);
		assert.deepEqual(f.notifications, []);
		await assert.rejects(f.output("chunk-2"), { code: "ENOENT" });

		await f.f8();
		assert.match(f.status.at(-1), /^Dictation: listening/);
		await f.reply(2, "fresh session");
		await f.feed(pcm(80, 6000), pcm(400));
		assert.equal((await f.waitForOutput("chunk-2")).voiced, 1280);
		await f.f8();
		await f.finished();
		assert.deepEqual(f.pastes, ["first", " second", "fresh session"]);
	} finally {
		await f.releaseOutput("capture");
	}
});

test("cancel supersedes a normal stop after FFmpeg exits but before inherited stdout closes", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	try {
		await f.holdCaptureOnStop();
		await f.f8();
		await f.waitForOutput("capture-held");
		await until(() => f.status.at(-1)?.includes("not listening"));
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.match(f.status.at(-1), /not listening.*1 pending/);
		await f.command("cancel");
		assert.match(f.status.at(-1), /partial chunk discarded/);
		await f.lateOutput("capture", pcm(400));
		await f.waitForOutput("capture-late");
		await f.reply(0, "completed");
		await f.reply(1, "unwanted partial");
		await f.finished();
		assert.deepEqual(f.pastes, ["completed"]);
		assert.deepEqual(f.notifications, []);
		await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });
	} finally {
		await f.releaseOutput("capture");
	}
});

test("normal stop drains trailing PCM written after FFmpeg exits", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	try {
		await f.holdCaptureOnStop();
		await f.f8();
		await f.waitForOutput("capture-held");
		await until(() => f.status.at(-1)?.includes("not listening"));
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		await f.lateOutput("capture", pcm(80, 6000));
		assert.deepEqual(await f.waitForOutput("capture-late"), { written: true });
		await assert.rejects(f.output("chunk-0"), { code: "ENOENT" });
	} finally {
		await f.releaseOutput("capture");
	}
	assert.equal((await f.waitForOutput("chunk-0")).voiced, 1280);
	await f.reply(0, "trailing audio");
	await f.finished();
	assert.deepEqual(f.pastes, ["trailing audio"]);
	assert.deepEqual(f.notifications, []);
});

test("normal stop finishes received PCM even if inherited stdout stays open", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	try {
		await f.holdCaptureOnStop();
		await f.f8();
		await f.waitForOutput("capture-held");
		await waitForExit(pid);
		await f.lateOutput("capture", pcm(80, 6000));
		assert.deepEqual(await f.waitForOutput("capture-late"), { written: true });
		await f.reply(0, "received before the deadline");
		await until(() => f.status.at(-1) === undefined, 5000);
		assert.equal((await f.output("chunk-0")).voiced, 1280);
		assert.deepEqual(f.pastes, ["received before the deadline"]);
		assert.ok(f.notifications.some(({ level, message }) => level === "warning" && /audio.*truncat/i.test(message)));
		assert.deepEqual(await f.audioDirectories(), []);
		await f.f8();
		assert.match(f.status.at(-1), /^Dictation: listening/);
	} finally {
		await f.releaseOutput("capture");
	}
});

test("capture failure reports the error and drains only completed chunks", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	await f.failCapture();
	await until(() => f.notifications.length > 0);
	assert.equal(f.notifications[0].level, "error");
	assert.match(f.notifications[0].message, /FFmpeg capture failed: Audio device disconnected/);
	assert.match(f.status.at(-1), /not listening.*2 pending/);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	await f.reply(0, "first");
	assert.equal((await f.waitForOutput("chunk-1")).voiced, 3200);
	await f.reply(1, "second");
	await f.finished();
	assert.deepEqual(f.pastes, ["first", " second"]);
	await assert.rejects(f.output("chunk-2"), { code: "ENOENT" });
});

test("unsolicited FFmpeg exit with code 0 reports capture failure and drains only completed chunks", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	await f.endCapture();
	await until(() => f.status.at(-1)?.includes("not listening"));
	await f.reply(0, "first");
	await f.reply(1, "second");
	await f.reply(2, "partial"); // Let a buggy extra transcription finish rather than timing out.
	await f.finished();
	assert.deepEqual(f.pastes, ["first", " second"]);
	assert.equal(f.notifications.length, 1);
	assert.equal(f.notifications[0].level, "error");
	assert.match(f.notifications[0].message, /FFmpeg.*unexpectedly/);
	await assert.rejects(f.output("chunk-2"), { code: "ENOENT" });
});

test("unsolicited capture exit discards trailing PCM and allows restart before inherited stdout closes", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	await f.splitCaptureExit();
	try {
		await until(() => f.status.at(-1)?.startsWith("Dictation: not listening"));
		assert.match(f.status.at(-1), /2 pending/);
		await f.f8();
		assert.match(f.notifications.at(-1).message, /busy/);
		await f.waitForOutput("capture-held");
		await f.lateOutput("capture", pcm(400)); // Would complete the partial phrase.
		await f.waitForOutput("capture-late");
		await f.reply(0, "first");
		assert.equal((await f.waitForOutput("chunk-1")).voiced, 3200);
		await f.reply(1, "second");
		await f.reply(2, "unwanted partial"); // Let a buggy extra backend finish promptly.
		await f.finished();
		assert.deepEqual(f.pastes, ["first", " second"]);
		assert.deepEqual(f.notifications.filter(({ level }) => level === "error").map(({ message }) => /FFmpeg.*unexpectedly/.test(message)), [true]);
		await assert.rejects(f.output("chunk-2"), { code: "ENOENT" });

		await f.f8();
		assert.match(f.status.at(-1), /^Dictation: listening/);
		await f.reply(2, "fresh session");
		await f.feed(pcm(80, 6000), pcm(400));
		assert.equal((await f.waitForOutput("chunk-2")).voiced, 1280);
		await f.f8();
		await f.finished();
		assert.deepEqual(f.pastes, ["first", " second", "fresh session"]);
	} finally {
		await f.releaseOutput("capture");
	}
});

test("transcription failure stops capture and discards queued and partial audio", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	await f.holdCaptureOnTerm();
	try {
		await f.failBackend(0);
		await f.waitForOutput("capture-term");
		assert.doesNotThrow(() => process.kill(pid, 0));
		assert.equal(f.status.at(-1), "Dictation: stopping microphone… • discarding pending audio…");
	} finally {
		await f.releaseCaptureOnTerm();
	}
	await f.finished();
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	assert.equal(f.status.at(-2), "Dictation: not listening • discarding pending audio…");
	assert.deepEqual(f.notifications, [{ message: "Dictation: Model unavailable (test fixture)", level: "error" }]);
	assert.deepEqual(f.pastes, []);
	await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });
});

test("backend output overflow stops capture and discards pending audio without waiting for inherited stdout", async (t) => {
	const f = await fixture(t, "scripted-late");
	await f.f8();
	const capture = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	await f.overflowBackend(0);
	try {
		await f.waitForOutput("backend-0-held");
		await f.waitForOutput("late-audio"); // FFmpeg emits a final pause on SIGTERM.
		await f.finished();
		assert.ok(f.status.some((value) => value?.includes("discarding pending audio")));
		assert.throws(() => process.kill(capture.pid, 0), { code: "ESRCH" });
		await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });

		await f.f8();
		assert.match(f.status.at(-1), /^Dictation: listening/);
		const statusCount = f.status.length;
		await f.lateOutput("backend-0", JSON.stringify({ text: "late transcript" }));
		await f.waitForOutput("backend-0-late");
		assert.equal(f.status.length, statusCount);
		assert.deepEqual(f.pastes, []);
		assert.deepEqual(f.notifications, [{ message: "Dictation: Subprocess produced too much output.", level: "error" }]);
	} finally {
		await f.releaseOutput("backend-0");
	}
	await f.feed(pcm(80, 6000), pcm(400));
	assert.equal((await f.waitForOutput("chunk-1")).voiced, 1280);
	await f.reply(1, "fresh session");
	await f.f8();
	await f.finished();
	assert.deepEqual(f.pastes, ["fresh session"]);
});

test("transcription timeout stops capture before a slow backend exits", async (t) => {
	const f = await fixture(t, "scripted-late");
	const realSetTimeout = globalThis.setTimeout;
	let expire;
	t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
		const timer = realSetTimeout(callback, ms, ...args);
		if (ms === 90_000) expire = () => {
			clearTimeout(timer);
			callback(...args);
		};
		return timer;
	});
	await f.f8();
	const capture = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400));
	const backend = await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	assert.equal(typeof expire, "function", "a 90-second deadline is armed");
	expire();
	await f.waitForOutput("backend-term-0");
	assert.deepEqual(f.notifications, [{ message: "Dictation: Local transcription timed out.", level: "error" }]);
	await until(() => {
		try { process.kill(capture.pid, 0); } catch (error) {
			if (error.code === "ESRCH") return true;
			throw error;
		}
		return false;
	});
	assert.doesNotThrow(() => process.kill(backend.pid, 0));
	await f.reply(0, "too late");
	await f.finished();
	assert.equal(await f.output("backend-output-0"), true);
	assert.deepEqual(f.pastes, []);
	await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });
});

test("shutdown interrupts a normal stop after FFmpeg exits while a descendant holds stdout open", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	const { pid } = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000));
	await f.waitForOutput("chunk-0");
	await f.reply(0, "completed");
	await until(() => f.pastes.length === 1);
	try {
		await f.holdCaptureOnStop();
		await f.f8();
		await f.waitForOutput("capture-held");
		await until(() => f.status.at(-1)?.includes("not listening"));
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.equal((await f.audioDirectories()).length, 1);
		const statusCount = f.status.length;
		const notifications = f.notifications.slice();
		await shutdownWhileOutputIsHeld(f);
		await f.lateOutput("capture", pcm(400)); // Would complete the partial phrase if still accepted.
		await f.waitForOutput("capture-late");
		await f.f8();
		await f.command("");
		assert.deepEqual(f.status.slice(statusCount), [undefined]);
		assert.deepEqual(f.notifications, notifications);
		assert.deepEqual(f.pastes, ["completed"]);
		await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });
	} finally {
		await f.releaseOutput("capture");
	}
});

test("shutdown cleans up after the backend exits even while a descendant holds stdout open", async (t) => {
	const f = await fixture(t, "scripted");
	await f.f8();
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400));
	const { pid } = await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	await f.splitBackendExit(0);
	try {
		await f.waitForOutput("backend-0-held");
		await waitForExit(pid);
		assert.equal((await f.audioDirectories()).length, 1);
		const statusCount = f.status.length;
		await shutdownWhileOutputIsHeld(f);
		await f.lateOutput("backend-0", JSON.stringify({ text: "late transcript" }));
		await f.waitForOutput("backend-0-late");
		assert.deepEqual(f.status.slice(statusCount), [undefined]);
		assert.deepEqual(f.notifications, []);
		assert.deepEqual(f.pastes, []);
		await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });
	} finally {
		await f.releaseOutput("backend-0");
	}
});

test("session shutdown kills a stuck backend and awaits cleanup, and can be called again", async (t) => {
	const f = await fixture(t, "transcribing");
	await f.f8();
	await f.waitForOutput("capture");
	await f.f8();
	const { pid } = await f.waitForOutput("backend");
	await f.shutdown();
	assert.equal(f.status.at(-1), undefined);
	await f.finished();
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	await f.shutdown();
	assert.deepEqual(f.pastes, []);
	assert.deepEqual(f.notifications, []);
});

test("shutdown ignores late capture and backend output and awaits cleanup on repeated calls", async (t) => {
	const f = await fixture(t, "scripted-late");
	await f.f8();
	const capture = await f.waitForOutput("capture");
	await f.feed(pcm(100, 4000), pcm(400), pcm(200, 4000), pcm(400), pcm(300, 4000));
	const backend = await f.waitForOutput("chunk-0");
	await until(() => f.status.at(-1)?.includes("2 pending"));
	const statusCount = f.status.length;
	let shutdownsFinished = 0;
	const stop = () => f.shutdown().then(async () => {
		shutdownsFinished++;
		assert.deepEqual(await f.audioDirectories(), []);
	});
	const shutdowns = Promise.all([stop(), stop()]);
	await f.waitForOutput("late-audio");
	await f.waitForOutput("backend-term-0");
	assert.equal(shutdownsFinished, 0);
	await f.reply(0, "late transcript");
	await shutdowns;
	assert.equal(await f.output("backend-output-0"), true);
	assert.throws(() => process.kill(capture.pid, 0), { code: "ESRCH" });
	assert.throws(() => process.kill(backend.pid, 0), { code: "ESRCH" });
	await assert.rejects(f.output("chunk-1"), { code: "ENOENT" });
	await f.f8();
	await f.command("");
	assert.deepEqual(f.status.slice(statusCount), [undefined]);
	assert.deepEqual(f.pastes, []);
	assert.deepEqual(f.notifications, []);
});

test("silence alone never reaches the backend, including on stop", async (t) => {
	const f = await fixture(t, "no-audio");
	await f.f8();
	await f.waitForOutput("capture");
	await f.f8();
	await f.finished();
	await assert.rejects(f.output("backend"), { code: "ENOENT" });
	assert.deepEqual(f.pastes, []);
});

for (const [mode, message, level] of [
	["capture-error", /permission denied/, "error"],
	["no-flush", /did not finish writing audio/, "error"],
	["backend-error", /Model not cached/, "error"],
	["bad-response", /Invalid response/, "error"],
]) {
	test(`${mode} shows a useful notice, leaves the draft unchanged and cleans up audio`, async (t) => {
		const f = await fixture(t, mode);
		await f.f8();
		const { pid } = await f.waitForOutput("capture");
		if (mode !== "capture-error") await f.f8();
		await f.finished();
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.deepEqual(f.pastes, []);
		assert.equal(f.draft.text, "before  after");
		assert.equal(f.notifications.length, 1);
		assert.equal(f.notifications[0].level, level);
		assert.match(f.notifications[0].message, message);
	});
}
