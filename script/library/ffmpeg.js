/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     Velix & Chelsea
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';

const crfMap = Object.freeze({
	low: '35',
	medium: '28',
	high: '23',
	ultra: '18',
});

const audCodec = Object.freeze({
	mp3: 'libmp3lame',
	aac: 'aac',
	m4a: 'aac',
	ogg: 'libopus',
	opus: 'libopus',
	wav: 'pcm_s16le',
	flac: 'flac',
});

const audioEffects = Object.freeze({
	bass: 'bass=g=8:f=110:w=0.6',
	bassboost: 'bass=g=12:f=110:w=0.6',
	nightcore: 'aresample=44100,asetrate=44100*1.25,aresample=44100,atempo=1.06',
	slowed: 'aresample=44100,asetrate=44100*0.85,aresample=44100',
	vaporwave: 'aresample=44100,asetrate=44100*0.8,aresample=44100,atempo=0.9',
	chipmunk: 'aresample=44100,asetrate=44100*1.5,aresample=44100',
	deep: 'aresample=44100,asetrate=44100*0.75,aresample=44100,atempo=1.1',
	fast: 'atempo=1.35',
	slow: 'atempo=0.8',
	reverse: 'areverse',
	normalize: 'loudnorm=I=-16:TP=-1.5:LRA=11',
	'8d': 'apulsator=hz=0.125',
	robot: "afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75",
	echo: 'aecho=0.8:0.88:60:0.4',
	reverb: 'aecho=0.8:0.9:40|60:0.35|0.25',
});

const tempPrefix = 'vlxyzo_';
const stderrLimit = 8_192;
const stdoutLimit = 16 * 1024 * 1024;
const defaultThreads = String(Math.max(1, Math.min(2, availableParallelism())));

const parseFps = raw => {
	if (!raw || typeof raw !== 'string') return 0;
	const [num, den] = raw.split('/').map(Number);
	if (!num || !den) return 0;
	return Math.round((num / den) * 100) / 100;
};

export const AUDIO_EFFECTS = Object.freeze(Object.keys(audioEffects));

export class FFmpegEngine {
	#ffmpegPath;
	#ffprobePath;
	#defaultTimeout;
	#threads;
	#maxConcurrency;
	#maxQueue;
	#maxStdoutBytes;
	#active = 0;
	#queue = [];
	#children = new Set();

	constructor(options = {}) {
		this.#ffmpegPath = options.customFfmpegPath ?? 'ffmpeg';
		this.#ffprobePath = options.customFfprobePath ?? 'ffprobe';
		this.#defaultTimeout = options.timeoutMs ?? 60_000;
		this.#threads = String(options.threads ?? defaultThreads);
		this.#maxConcurrency = Math.max(1, Number(options.maxConcurrency) || 1);
		this.#maxQueue = Math.max(1, Number(options.maxQueue) || 12);
		this.#maxStdoutBytes = Math.max(1024, Number(options.maxStdoutBytes) || stdoutLimit);
	}

	get stats() {
		return {
			active: this.#active,
			queued: this.#queue.length,
			maxConcurrency: this.#maxConcurrency,
			maxQueue: this.#maxQueue,
		};
	}

	#enqueue(fn, signal) {
		if (signal?.aborted) {
			return Promise.reject(signal.reason ?? new Error('FFmpeg task aborted'));
		}

		return new Promise((resolve, reject) => {
			if (this.#active < this.#maxConcurrency) {
				this.#runTask(fn, resolve, reject);
				return;
			}

			if (this.#queue.length >= this.#maxQueue) {
				const err = new Error('FFmpeg queue is full, please try again shortly');
				err.code = 'FFMPEG_BUSY';
				reject(err);
				return;
			}

			const item = { fn, resolve, reject, signal, onAbort: null };
			if (signal) {
				item.onAbort = () => {
					const idx = this.#queue.indexOf(item);
					if (idx !== -1) this.#queue.splice(idx, 1);
					reject(signal.reason ?? new Error('FFmpeg task aborted'));
				};
				signal.addEventListener('abort', item.onAbort, { once: true });
			}
			this.#queue.push(item);
		});
	}

	#runTask(fn, resolve, reject) {
		this.#active++;
		Promise.resolve()
			.then(fn)
			.then(resolve, reject)
			.finally(() => {
				this.#active--;
				this.#drain();
			});
	}

	#drain() {
		while (this.#active < this.#maxConcurrency && this.#queue.length > 0) {
			const item = this.#queue.shift();
			if (item.signal && item.onAbort) {
				item.signal.removeEventListener('abort', item.onAbort);
			}
			if (item.signal?.aborted) {
				item.reject(item.signal.reason ?? new Error('FFmpeg task aborted'));
				continue;
			}
			this.#runTask(item.fn, item.resolve, item.reject);
		}
	}

	#spawn(bin, args, options = {}) {
		const {
			timeoutMs = this.#defaultTimeout,
			captureStdout = false,
			maxStdoutBytes = this.#maxStdoutBytes,
			signal,
		} = options;

		return new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(signal.reason ?? new Error(`${bin} aborted`));
				return;
			}

			const child = spawn(bin, args, {
				stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
			});
			this.#children.add(child);

			const stdoutChunks = [];
			const stderrChunks = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;
			let settled = false;

			const cleanup = () => {
				clearTimeout(timer);
				this.#children.delete(child);
				if (signal && onAbort) signal.removeEventListener('abort', onAbort);
			};

			const fail = err => {
				if (settled) return;
				settled = true;
				stdoutChunks.length = 0;
				stderrChunks.length = 0;
				cleanup();
				reject(err);
			};

			const onAbort = signal
				? () => {
						child.kill('SIGKILL');
						fail(signal.reason ?? new Error(`${bin} aborted`));
					}
				: null;

			if (signal && onAbort) {
				signal.addEventListener('abort', onAbort, { once: true });
			}

			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				fail(new Error(`${bin} timed out after ${timeoutMs}ms`));
			}, timeoutMs);

			if (captureStdout && child.stdout) {
				child.stdout.on('data', chunk => {
					stdoutBytes += chunk.length;
					if (stdoutBytes > maxStdoutBytes) {
						child.kill('SIGKILL');
						fail(new Error(`${bin} stdout exceeded ${maxStdoutBytes} bytes`));
						return;
					}
					stdoutChunks.push(chunk);
				});
			}

			if (child.stderr) {
				child.stderr.on('data', chunk => {
					stderrChunks.push(chunk);
					stderrBytes += chunk.length;
					while (stderrBytes > stderrLimit && stderrChunks.length > 1) {
						stderrBytes -= stderrChunks.shift().length;
					}
				});
			}

			child.on('error', err => fail(new Error(`Failed to start ${bin}: ${err.message}`)));

			child.on('close', (code, sig) => {
				if (settled) return;
				settled = true;
				cleanup();

				if (code === 0) {
					resolve(captureStdout ? Buffer.concat(stdoutChunks) : Buffer.alloc(0));
					return;
				}

				const stderrMsg = Buffer.concat(stderrChunks).toString('utf8').trim();
				reject(
					new Error(
						`${bin} failed (${code ?? 'NULL'}/${sig ?? 'NO_SIGNAL'}): ${stderrMsg}`
					)
				);
			});
		});
	}

	async #outputSize(res) {
		if (Buffer.isBuffer(res)) return res.length;
		const info = await stat(res);
		return info.size;
	}

	async #process(input, inputExt, outputExt, buildArgs, options = {}) {
		const isPath = typeof input === 'string';
		if (!isPath && (!Buffer.isBuffer(input) || input.length === 0)) {
			throw new Error('Invalid or empty input provided to FFmpeg');
		}

		const { timeoutMs, signal, outputPath: customOut, returnPath = false } = options;

		return this.#enqueue(async () => {
			const id = randomUUID();
			const inPath = isPath ? input : join(tmpdir(), `${tempPrefix}in_${id}.${inputExt}`);
			const outPath = customOut ?? join(tmpdir(), `${tempPrefix}out_${id}.${outputExt}`);
			let keepOutput = returnPath || Boolean(customOut);

			try {
				if (!isPath) await writeFile(inPath, input);

				const args = [
					'-hide_banner',
					'-loglevel',
					'error',
					'-nostdin',
					'-threads',
					this.#threads,
					...buildArgs(inPath, outPath),
				];

				await this.#spawn(this.#ffmpegPath, args, {
					timeoutMs: timeoutMs ?? this.#defaultTimeout,
					signal,
				});

				return keepOutput ? outPath : await readFile(outPath);
			} catch (err) {
				keepOutput = false;
				throw err;
			} finally {
				const jobs = [];
				if (!isPath) jobs.push(unlink(inPath));
				if (!keepOutput) jobs.push(unlink(outPath));
				if (jobs.length) await Promise.allSettled(jobs);
			}
		}, signal);
	}

	async cleanupTemp(maxAgeMs = 30 * 60_000) {
		const dir = tmpdir();
		const now = Date.now();
		let removed = 0;

		try {
			const files = await readdir(dir);
			await Promise.allSettled(
				files
					.filter(
						name =>
							name.startsWith(`${tempPrefix}in_`) ||
							name.startsWith(`${tempPrefix}out_`)
					)
					.map(async name => {
						const fullPath = join(dir, name);
						const info = await stat(fullPath);
						if (now - info.mtimeMs > maxAgeMs) {
							await unlink(fullPath);
							removed++;
						}
					})
			);
		} catch {}

		return removed;
	}

	killAll() {
		while (this.#queue.length > 0) {
			const item = this.#queue.shift();
			if (item.signal && item.onAbort) {
				item.signal.removeEventListener('abort', item.onAbort);
			}
			const err = new Error('FFmpeg engine shutting down');
			err.code = 'FFMPEG_SHUTDOWN';
			item.reject(err);
		}

		for (const child of this.#children) {
			try {
				child.kill('SIGKILL');
			} catch {}
		}
		this.#children.clear();
	}

	async probe(input, options = {}) {
		const isPath = typeof input === 'string';
		if (!isPath && (!Buffer.isBuffer(input) || input.length === 0)) {
			throw new Error('Invalid or empty input provided to ffprobe');
		}

		const id = randomUUID();
		const inPath = isPath ? input : join(tmpdir(), `${tempPrefix}in_${id}.tmp`);

		try {
			if (!isPath) await writeFile(inPath, input);

			const raw = await this.#spawn(
				this.#ffprobePath,
				['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inPath],
				{
					timeoutMs: options.timeoutMs ?? 15_000,
					captureStdout: true,
					maxStdoutBytes: 1024 * 1024,
					signal: options.signal,
				}
			);

			const data = JSON.parse(raw.toString('utf8'));
			const streams = Array.isArray(data.streams) ? data.streams : [];
			const fmt = data.format ?? {};
			const v = streams.find(s => s.codec_type === 'video');
			const a = streams.find(s => s.codec_type === 'audio');

			return {
				duration: Number(fmt.duration) || 0,
				size: Number(fmt.size) || 0,
				bitrate: Number(fmt.bit_rate) || 0,
				format: fmt.format_name ?? null,
				width: v?.width ?? null,
				height: v?.height ?? null,
				fps: parseFps(v?.avg_frame_rate || v?.r_frame_rate),
				videoCodec: v?.codec_name ?? null,
				audioCodec: a?.codec_name ?? null,
				hasVideo: Boolean(v),
				hasAudio: Boolean(a),
			};
		} finally {
			if (!isPath) await unlink(inPath).catch(() => {});
		}
	}

	async toVoice(input, options = {}) {
		return this.#process(
			input,
			'tmp',
			'ogg',
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-vn',
				'-ac',
				'1',
				'-ar',
				'48000',
				'-c:a',
				'libopus',
				'-application',
				'voip',
				'-b:a',
				String(options.bitrate ?? '32k'),
				'-vbr',
				'on',
				'-compression_level',
				'6',
				'-frame_duration',
				'60',
				outPath,
			],
			{ ...options, timeoutMs: options.timeoutMs ?? 60_000 }
		);
	}

	async toSticker(input, isAnimated = false, options = {}) {
		if (isAnimated) {
			const maxSec = Math.min(3, Math.max(0.1, Number(options.duration) || 3));
			const runPass = (fps, crf, bitrate, maxrate, bufsize, cpuUsed) =>
				this.#process(
					input,
					'mp4',
					'webm',
					(inPath, outPath) => [
						'-y',
						'-i',
						inPath,
						'-t',
						String(maxSec),
						'-an',
						'-c:v',
						'libvpx-vp9',
						'-pix_fmt',
						'yuva420p',
						'-vf',
						`fps=${fps},scale='if(gt(iw,ih),512,-2)':'if(gt(iw,ih),-2,512)'`,
						'-deadline',
						'good',
						'-cpu-used',
						String(cpuUsed),
						'-row-mt',
						'1',
						'-crf',
						String(crf),
						'-b:v',
						bitrate,
						'-maxrate',
						maxrate,
						'-bufsize',
						bufsize,
						'-auto-alt-ref',
						'0',
						outPath,
					],
					{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
				);

			let res = await runPass(24, 34, '200k', '260k', '400k', 4);
			if ((await this.#outputSize(res)) > 256 * 1024) {
				if (typeof res === 'string' && !options.outputPath)
					await unlink(res).catch(() => {});
				res = await runPass(18, 42, '110k', '150k', '220k', 5);
			}
			return res;
		}

		const runStatic = quality =>
			this.#process(
				input,
				'png',
				'webp',
				(inPath, outPath) => [
					'-y',
					'-i',
					inPath,
					'-c:v',
					'libwebp',
					'-lossless',
					'0',
					'-q:v',
					String(quality),
					'-compression_level',
					'4',
					'-vf',
					"scale='if(gt(iw,ih),512,-2)':'if(gt(iw,ih),-2,512)'",
					outPath,
				],
				{ ...options, timeoutMs: options.timeoutMs ?? 30_000 }
			);

		let res = await runStatic(82);
		if ((await this.#outputSize(res)) > 512 * 1024) {
			if (typeof res === 'string' && !options.outputPath) await unlink(res).catch(() => {});
			res = await runStatic(58);
		}
		return res;
	}

	async toTelescope(input, options = {}) {
		return this.#process(
			input,
			'mp4',
			'mp4',
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-t',
				'60',
				'-vf',
				"crop=w='min(iw,ih)':h='min(iw,ih)',scale=384:384",
				'-c:v',
				'libx264',
				'-pix_fmt',
				'yuv420p',
				'-preset',
				'veryfast',
				'-crf',
				'27',
				'-c:a',
				'aac',
				'-ac',
				'1',
				'-b:a',
				'64k',
				'-movflags',
				'+faststart',
				outPath,
			],
			{ ...options, timeoutMs: options.timeoutMs ?? 120_000 }
		);
	}

	async compressVideo(input, quality = 'medium', options = {}) {
		const crf = crfMap[quality] ?? crfMap.medium;
		const maxWidth = Math.max(320, Number(options.maxWidth) || 1280);
		const preset = options.preset ?? (quality === 'low' ? 'superfast' : 'veryfast');

		return this.#process(
			input,
			'mp4',
			'mp4',
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-vf',
				`scale='trunc(min(${maxWidth},iw)/2)*2':-2`,
				'-c:v',
				'libx264',
				'-pix_fmt',
				'yuv420p',
				'-preset',
				preset,
				'-crf',
				crf,
				'-c:a',
				'aac',
				'-b:a',
				String(options.bitrate ?? '96k'),
				'-movflags',
				'+faststart',
				outPath,
			],
			{ ...options, timeoutMs: options.timeoutMs ?? 180_000 }
		);
	}

	async toMP3(input, bitrate = '192k', options = {}) {
		return this.#process(
			input,
			'tmp',
			'mp3',
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath, '-vn', '-c:a', 'libmp3lame'];
				if (!bitrate || bitrate === 'vbr') {
					args.push('-q:a', '2');
				} else {
					args.push('-b:a', String(bitrate));
				}
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	async extractAudio(input, format = 'mp3', options = {}) {
		const ext = String(format).toLowerCase();
		const codec = audCodec[ext];
		if (!codec) {
			throw new Error(`Unsupported audio format: ${format}`);
		}

		return this.#process(
			input,
			'tmp',
			ext,
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath, '-vn', '-c:a', codec];
				if (ext === 'mp3' || ext === 'aac' || ext === 'm4a') {
					args.push('-b:a', String(options.bitrate ?? '128k'));
				} else if (ext === 'ogg' || ext === 'opus') {
					args.push('-b:a', String(options.bitrate ?? '96k'));
				}
				if (ext === 'm4a') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	async audioEffect(input, effect, options = {}) {
		const key = String(effect).toLowerCase();
		const filter = audioEffects[key];
		if (!filter) {
			throw new Error(`Unsupported audio effect: ${effect}`);
		}

		const ext = String(options.format ?? 'mp3').toLowerCase();
		const codec = audCodec[ext];
		if (!codec) {
			throw new Error(`Unsupported audio format: ${ext}`);
		}

		const maxSec =
			key === 'reverse' ? Math.min(180, Number(options.duration) || 180) : options.duration;

		return this.#process(
			input,
			'tmp',
			ext,
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath, '-vn'];
				if (maxSec) args.push('-t', String(maxSec));
				args.push('-af', filter, '-c:a', codec);
				if (ext === 'mp3' || ext === 'aac' || ext === 'm4a') {
					args.push('-b:a', String(options.bitrate ?? '128k'));
				} else if (ext === 'ogg' || ext === 'opus') {
					args.push('-b:a', String(options.bitrate ?? '96k'));
				}
				if (ext === 'm4a') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	async gifToMp4(input, options = {}) {
		return this.#process(
			input,
			'gif',
			'mp4',
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-an',
				'-c:v',
				'libx264',
				'-preset',
				'veryfast',
				'-crf',
				'24',
				'-movflags',
				'+faststart',
				'-pix_fmt',
				'yuv420p',
				'-vf',
				'scale=trunc(iw/2)*2:trunc(ih/2)*2',
				outPath,
			],
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	async toGif(input, options = {}) {
		const width = Math.min(480, Math.max(120, Number(options.width) || 320));
		const fps = Math.min(20, Math.max(5, Number(options.fps) || 12));
		const duration = Math.min(15, Math.max(1, Number(options.duration) || 10));
		const vf = `fps=${fps},scale='min(${width},iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;

		return this.#process(
			input,
			'mp4',
			'gif',
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-t',
				String(duration),
				'-an',
				'-vf',
				vf,
				outPath,
			],
			{ ...options, timeoutMs: options.timeoutMs ?? 60_000 }
		);
	}

	async trim(input, start = 0, duration = null, options = {}) {
		const ext = String(options.ext ?? 'mp4').toLowerCase();
		const reencode = Boolean(options.reencode);
		const safeStart = Math.max(0, Number(start) || 0);

		return this.#process(
			input,
			ext,
			ext,
			(inPath, outPath) => {
				const args = ['-y', '-ss', String(safeStart), '-i', inPath];
				if (duration !== null && duration !== undefined && Number(duration) > 0) {
					args.push('-t', String(Number(duration)));
				}
				if (reencode) {
					args.push(
						'-c:v',
						'libx264',
						'-preset',
						'veryfast',
						'-crf',
						'24',
						'-pix_fmt',
						'yuv420p',
						'-c:a',
						'aac'
					);
				} else {
					args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
				}
				if (ext === 'mp4') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	async removeAudio(input, options = {}) {
		const ext = String(options.ext ?? 'mp4').toLowerCase();
		return this.#process(
			input,
			ext,
			ext,
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath, '-c:v', 'copy', '-an'];
				if (ext === 'mp4') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 30_000 }
		);
	}

	async mergeAudio(videoInput, audioInput, options = {}) {
		const isVidPath = typeof videoInput === 'string';
		const isAudPath = typeof audioInput === 'string';
		if (!isVidPath && (!Buffer.isBuffer(videoInput) || videoInput.length === 0)) {
			throw new Error('Invalid or empty video input');
		}
		if (!isAudPath && (!Buffer.isBuffer(audioInput) || audioInput.length === 0)) {
			throw new Error('Invalid or empty audio input');
		}

		const { timeoutMs, signal, outputPath: customOut, returnPath = false } = options;

		return this.#enqueue(async () => {
			const id = randomUUID();
			const vidPath = isVidPath ? videoInput : join(tmpdir(), `${tempPrefix}in_v_${id}.mp4`);
			const audPath = isAudPath ? audioInput : join(tmpdir(), `${tempPrefix}in_a_${id}.tmp`);
			const outPath = customOut ?? join(tmpdir(), `${tempPrefix}out_${id}.mp4`);
			let keepOutput = returnPath || Boolean(customOut);

			try {
				const writes = [];
				if (!isVidPath) writes.push(writeFile(vidPath, videoInput));
				if (!isAudPath) writes.push(writeFile(audPath, audioInput));
				if (writes.length) await Promise.all(writes);

				await this.#spawn(
					this.#ffmpegPath,
					[
						'-hide_banner',
						'-loglevel',
						'error',
						'-nostdin',
						'-threads',
						this.#threads,
						'-y',
						'-i',
						vidPath,
						'-i',
						audPath,
						'-map',
						'0:v:0',
						'-map',
						'1:a:0',
						'-c:v',
						'copy',
						'-c:a',
						'aac',
						'-b:a',
						String(options.bitrate ?? '128k'),
						'-shortest',
						'-movflags',
						'+faststart',
						outPath,
					],
					{ timeoutMs: timeoutMs ?? 90_000, signal }
				);

				return keepOutput ? outPath : await readFile(outPath);
			} catch (err) {
				keepOutput = false;
				throw err;
			} finally {
				const jobs = [];
				if (!isVidPath) jobs.push(unlink(vidPath));
				if (!isAudPath) jobs.push(unlink(audPath));
				if (!keepOutput) jobs.push(unlink(outPath));
				if (jobs.length) await Promise.allSettled(jobs);
			}
		}, signal);
	}

	async getThumbnail(input, timestampSeconds = 1, options = {}) {
		const safeTs = Math.max(0, Number(timestampSeconds) || 0);
		const captureAt = sec =>
			this.#process(
				input,
				'mp4',
				'jpg',
				(inPath, outPath) => [
					'-y',
					'-ss',
					String(sec),
					'-i',
					inPath,
					'-frames:v',
					'1',
					'-vf',
					"scale='min(640,iw)':-2",
					'-q:v',
					'3',
					outPath,
				],
				{ ...options, timeoutMs: options.timeoutMs ?? 30_000 }
			);

		try {
			return await captureAt(safeTs);
		} catch (err) {
			if (safeTs > 0 && (err?.code === 'ENOENT' || /FFmpeg failed/i.test(err?.message))) {
				return await captureAt(0);
			}
			throw err;
		}
	}

	async customRun(args, timeoutOrOptions = {}, captureStdout = true) {
		const opts =
			typeof timeoutOrOptions === 'number'
				? { timeoutMs: timeoutOrOptions, captureStdout }
				: { captureStdout, ...timeoutOrOptions };

		return this.#enqueue(
			() =>
				this.#spawn(
					this.#ffmpegPath,
					[
						'-hide_banner',
						'-loglevel',
						'error',
						'-nostdin',
						'-threads',
						this.#threads,
						...args,
					],
					{
						timeoutMs: opts.timeoutMs ?? this.#defaultTimeout,
						captureStdout: opts.captureStdout,
						maxStdoutBytes: opts.maxStdoutBytes,
						signal: opts.signal,
					}
				),
			opts.signal
		);
	}
}

export const ffmpeg = new FFmpegEngine();
export default ffmpeg;
