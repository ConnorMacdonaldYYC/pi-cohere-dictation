import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

async function until(check) {
	const end = Date.now() + 5000;
	while (!(await check())) {
		assert.ok(Date.now() < end, "Timed out waiting for dictation");
		await sleep(10);
	}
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
	Object.assign(process.env, env);
	const { default: register } = await import(pathToFileURL(entry).href);
	register({
		registerShortcut: (key, options) => shortcuts.set(key, options.handler),
		registerCommand: (key, options) => commands.set(key, options.handler),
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
	return {
		ctx, draft, status, notifications, pastes,
		f8: () => shortcuts.get("f8")(ctx),
		command: (args) => commands.get("dictate")(args, ctx),
		shutdown: () => events.get("session_shutdown")(),
		python, waitForOutput, output,
		finished: async () => {
			await until(() => status.length > 0 && status.at(-1) === undefined);
			assert.deepEqual(await readdir(scratch), []);
		},
	};
}

test("F8 starts AVFoundation and stops with q; the flushed WAV becomes an editable cursor insertion only", async (t) => {
	const f = await fixture(t, "success");
	await f.f8();
	assert.match(f.status.at(-1), /recording/);
	const capture = await f.waitForOutput("capture");
	assert.equal(capture.args[capture.args.indexOf("-i") + 1], "none:default");
	assert.equal(capture.args[capture.args.indexOf("-t") + 1], "60");
	assert.equal((await stat(dirname(capture.audio))).mode & 0o777, 0o700);
	assert.deepEqual(f.pastes, []);
	await f.f8();
	await f.finished();
	assert.equal(await f.output("input"), "q\n");
	const backend = await f.output("backend");
	assert.equal(backend.audio, capture.audio);
	assert.equal(backend.bytes, 512);
	assert.equal(backend.args.at(-1), "auto");
	assert.ok(f.status.some((value) => value?.includes("transcribing locally")));
	assert.deepEqual(f.pastes, ["add dictated words"]);
	assert.equal(f.draft.text, "before add dictated words after");
	assert.deepEqual(f.notifications, []);
});

test("/dictate uses the environment overrides, and transcription runs when FFmpeg reaches its limit", async (t) => {
	const f = await fixture(t, "capture-limit");
	process.env.PI_DICTATION_AUDIO_DEVICE = "Built-in Microphone";
	process.env.PI_DICTATION_LANGUAGE = "en";
	await f.command("");
	await f.finished();
	const { args } = await f.output("capture");
	assert.equal(args[args.indexOf("-i") + 1], "none:Built-in Microphone");
	assert.equal((await f.output("backend")).args.at(-1), "en");
	assert.deepEqual(f.pastes, ["add dictated words"]);
});

test("non-TUI handlers never start recording or touch the UI", async (t) => {
	const f = await fixture(t, "success");
	f.ctx.mode = "rpc";
	await f.f8();
	await f.command("");
	await f.command("cancel");
	assert.deepEqual(f.status, []);
	assert.deepEqual(f.notifications, []);
	await assert.rejects(f.output("capture"), { code: "ENOENT" });
});

test("/dictate cancel terminates capture and removes its private directory without transcription", async (t) => {
	const f = await fixture(t, "success");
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

test("a second toggle while transcribing stays busy; cancel kills the backend without pasting", async (t) => {
	const f = await fixture(t, "transcribing");
	await f.f8();
	const capture = await f.waitForOutput("capture");
	await f.f8();
	const backend = await f.waitForOutput("backend");
	await f.f8();
	assert.match(f.notifications[0].message, /Dictation is busy/);
	assert.equal((await f.output("capture")).pid, capture.pid);
	await f.command("cancel");
	await f.finished();
	assert.throws(() => process.kill(backend.pid, 0), { code: "ESRCH" });
	assert.deepEqual(f.pastes, []);
	assert.equal(f.notifications.length, 1);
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

for (const [mode, message, level] of [
	["recording-error", /permission denied/, "error"],
	["no-flush", /did not finish writing audio/, "error"],
	["backend-error", /Model not cached/, "error"],
	["bad-response", /Invalid response/, "error"],
	["no-audio", /no audio was recorded/, "warning"],
]) {
	test(`${mode} shows a useful notice, leaves the draft unchanged and cleans up audio`, async (t) => {
		const f = await fixture(t, mode);
		await f.f8();
		if (mode !== "recording-error") {
			await f.waitForOutput("capture");
			await f.f8();
		}
		await f.finished();
		assert.deepEqual(f.pastes, []);
		assert.equal(f.draft.text, "before  after");
		assert.equal(f.notifications.length, 1);
		assert.equal(f.notifications[0].level, level);
		assert.match(f.notifications[0].message, message);
	});
}
