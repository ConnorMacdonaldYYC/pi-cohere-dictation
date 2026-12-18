export const PCM = { sampleRate: 16_000, channels: 1, bytesPerSample: 2, rawFormat: "s16le" } as const;
const BLOCK_ALIGN = PCM.channels * PCM.bytesPerSample;
const BYTE_RATE = PCM.sampleRate * BLOCK_ALIGN;
// Use short sound-level windows to reduce boundary quantization.
const FRAME_MS = 1;
const FRAME_BYTES = BYTE_RATE * FRAME_MS / 1000;
const PAUSE_FRAMES = 400 / FRAME_MS;
const MAX_PHRASE_FRAMES = 15_000 / FRAME_MS;
const PADDING_FRAMES = 100 / FRAME_MS;
const SPEECH_RMS = 500;

function hasSpeech(frame: Buffer) {
	let energy = 0;
	for (let offset = 0; offset < frame.length; offset += PCM.bytesPerSample) {
		const sample = frame.readInt16LE(offset);
		energy += sample * sample;
	}
	return energy >= SPEECH_RMS ** 2 * (frame.length / PCM.bytesPerSample);
}

export class Chunker {
	private remainder = Buffer.alloc(0);
	private frames: Buffer[] = [];
	private padding: Buffer[] = [];
	private quiet = 0;
	private phraseFrames = 0;
	private emit: (frames: Buffer[]) => boolean;

	constructor(emit: (frames: Buffer[]) => boolean) {
		this.emit = emit;
	}

	write(data: Buffer) {
		const bytes = this.remainder.length ? Buffer.concat([this.remainder, data]) : data;
		let offset = 0;
		for (; offset + FRAME_BYTES <= bytes.length; offset += FRAME_BYTES) {
			const frame = bytes.subarray(offset, offset + FRAME_BYTES);
			if (hasSpeech(frame)) {
				if (!this.frames.length) this.frames = this.padding.splice(0);
				this.quiet = 0;
			} else if (this.frames.length) this.quiet++;
			else {
				this.padding.push(frame);
				if (this.padding.length > PADDING_FRAMES) this.padding.shift();
				continue;
			}
			this.frames.push(frame);
			// Elapsed phrase time starts at speech onset and includes quiet frames, but not leading padding.
			this.phraseFrames++;
			if (this.quiet === PAUSE_FRAMES || this.phraseFrames === MAX_PHRASE_FRAMES) {
				this.padding = this.frames.slice(-PADDING_FRAMES);
				this.frames.length -= Math.max(0, this.quiet - PADDING_FRAMES);
				const completed = this.frames;
				this.frames = [];
				this.phraseFrames = 0;
				if (!this.emit(completed)) return;
			}
		}
		this.remainder = Buffer.from(bytes.subarray(offset));
	}

	finish() {
		const tail = this.remainder.subarray(0, this.remainder.length - this.remainder.length % BLOCK_ALIGN);
		if (tail.length && hasSpeech(tail)) {
			if (!this.frames.length) this.frames = this.padding.splice(0);
			this.frames.push(tail);
		} else if (this.frames.length) {
			if (this.quiet > PADDING_FRAMES) this.frames.length -= this.quiet - PADDING_FRAMES;
			else if (tail.length && this.quiet < PADDING_FRAMES) this.frames.push(tail);
		}
		if (this.frames.length) this.emit(this.frames);
		this.frames = [];
		this.remainder = Buffer.alloc(0);
	}
}

export function wav(frames: Buffer[]) {
	const length = frames.reduce((sum, frame) => sum + frame.length, 0);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(length + 36, 4);
	header.write("WAVEfmt ", 8);
	header.writeUInt32LE(16, 16); // PCM format header length
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(PCM.channels, 22);
	header.writeUInt32LE(PCM.sampleRate, 24);
	header.writeUInt32LE(BYTE_RATE, 28);
	header.writeUInt16LE(BLOCK_ALIGN, 32);
	header.writeUInt16LE(PCM.bytesPerSample * 8, 34);
	header.write("data", 36);
	header.writeUInt32LE(length, 40);
	return Buffer.concat([header, ...frames], header.length + length);
}
