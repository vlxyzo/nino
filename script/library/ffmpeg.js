/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';

const aud_fx_map = Object.freeze({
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

const aud_codecs = Object.freeze({
	mp3: 'libmp3lame',
	aac: 'aac',
	m4a: 'aac',
	ogg: 'libopus',
	opus: 'libopus',
	wav: 'pcm_s16le',
	flac: 'flac',
});

const crf_map = Object.freeze({
	low: '35',
	medium: '28',
	high: '23',
	ultra: '18',
});

const anim_stc_passes = [
	{ fps: 24, crf: 34, bitrate: '200k', maxrate: '260k', bufsize: '400k', cpuUsed: 4 },
	{ fps: 18, crf: 42, bitrate: '110k', maxrate: '150k', bufsize: '220k', cpuUsed: 5 },
	{ fps: 12, crf: 48, bitrate: '70k', maxrate: '95k', bufsize: '140k', cpuUsed: 6 },
];

const temp_prfx = 'vlxyzo_';
const stderr_limit = 8_192;
const stdout_limit = 16 * 1024 * 1024;
const tgmax_bytes = 48 * 1024 * 1024;
const dflt_threads = String(Math.max(1, Math.min(2, availableParallelism())));
const ext_re = /^[a-z0-9]{1,8}$/;
const static_stc_q = [82, 58, 40];

function makeError(message, code) {
	const err = new Error(message);
	err.code = code;
	return err;
}

function assertExt(ext) {
	const clean = String(ext).toLowerCase();
	if (!ext_re.test(clean)) throw new Error(`Invalid file extension: ${ext}`);
	return clean;
}

function validateInput(input, label = 'FFmpeg') {
	if (typeof input === 'string') {
		if (!input.trim()) throw new Error(`Empty file path provided to ${label}`);
		return true;
	}

	if (!Buffer.isBuffer(input) || input.length === 0) {
		throw new Error(`Invalid or empty input provided to ${label}`);
	}

	return false;
}

function parseFps(raw) {
	if (!raw || typeof raw !== 'string') return 0;
	const [num, den] = raw.split('/').map(Number);
	if (!num || !den) return 0;
	return Math.round((num / den) * 100) / 100;
}

function parseBitrateBps(value, fallback = 96_000) {
	if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
	const match = String(value ?? '')
		.trim()
		.toLowerCase()
		.match(/^(\d+(?:\.\d+)?)([km])?$/);

	if (!match) return fallback;
	const mult = match[2] === 'm' ? 1_000_000 : match[2] === 'k' ? 1_000 : 1;
	return Math.round(Number(match[1]) * mult);
}

function audioOutputArgs(ext, bitrate) {
	const args = ['-c:a', aud_codecs[ext]];
	if (ext === 'mp3' || ext === 'aac' || ext === 'm4a') {
		args.push('-b:a', String(bitrate ?? '128k'));
	} else if (ext === 'ogg' || ext === 'opus') {
		args.push('-b:a', String(bitrate ?? '96k'));
	}

	if (ext === 'm4a') args.push('-movflags', '+faststart');
	return args;
}

function buildAtempoChain(speed) {
	const parts = [];
	let remaining = speed;

	while (remaining > 2) {
		parts.push('atempo=2');
		remaining /= 2;
	}

	while (remaining < 0.5) {
		parts.push('atempo=0.5');
		remaining /= 0.5;
	}

	parts.push(`atempo=${remaining.toFixed(4)}`);
	return parts.join(',');
}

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
		this.#threads = String(options.threads ?? dflt_threads);
		this.#maxConcurrency = Math.max(1, Number(options.maxConcurrency) || 1);
		this.#maxQueue = Math.max(1, Number(options.maxQueue) || 12);
		this.#maxStdoutBytes = Math.max(1024, Number(options.maxStdoutBytes) || stdout_limit);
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
			return Promise.reject(
				signal.reason ?? makeError('FFmpeg task aborted', 'FFMPEG_ABORTED')
			);
		}

		return new Promise((resolve, reject) => {
			if (this.#active < this.#maxConcurrency) {
				this.#runTask(fn, resolve, reject);
				return;
			}

			if (this.#queue.length >= this.#maxQueue) {
				reject(makeError('FFmpeg queue is full, please try again shortly', 'FFMPEG_BUSY'));
				return;
			}

			const item = { fn, resolve, reject, signal, onAbort: null };
			if (signal) {
				item.onAbort = () => {
					const idx = this.#queue.indexOf(item);
					if (idx !== -1) this.#queue.splice(idx, 1);
					reject(signal.reason ?? makeError('FFmpeg task aborted', 'FFMPEG_ABORTED'));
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
				item.reject(
					item.signal.reason ?? makeError('FFmpeg task aborted', 'FFMPEG_ABORTED')
				);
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
				reject(signal.reason ?? makeError(`${bin} aborted`, 'FFMPEG_ABORTED'));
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
						fail(signal.reason ?? makeError(`${bin} aborted`, 'FFMPEG_ABORTED'));
					}
				: null;

			if (signal && onAbort) {
				signal.addEventListener('abort', onAbort, { once: true });
			}

			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				fail(makeError(`${bin} timed out after ${timeoutMs}ms`, 'FFMPEG_TIMEOUT'));
			}, timeoutMs);

			if (captureStdout && child.stdout) {
				child.stdout.on('data', chunk => {
					if (settled) return;
					stdoutBytes += chunk.length;

					if (stdoutBytes > maxStdoutBytes) {
						child.kill('SIGKILL');
						fail(
							makeError(
								`${bin} stdout exceeded ${maxStdoutBytes} bytes`,
								'FFMPEG_STDOUT_LIMIT'
							)
						);
						return;
					}

					stdoutChunks.push(chunk);
				});
			}

			if (child.stderr) {
				child.stderr.on('data', chunk => {
					if (settled) return;
					stderrChunks.push(chunk);
					stderrBytes += chunk.length;

					while (stderrBytes > stderr_limit && stderrChunks.length > 1) {
						stderrBytes -= stderrChunks.shift().length;
					}

					if (stderrBytes > stderr_limit) {
						const tail = stderrChunks[0].subarray(-stderr_limit);
						stderrChunks[0] = tail;
						stderrBytes = tail.length;
					}
				});
			}

			child.on('error', fail);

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
					makeError(
						`${bin} failed (${code ?? 'NULL'}/${sig ?? 'NO_SIGNAL'}): ${stderrMsg}`,
						'FFMPEG_EXIT'
					)
				);
			});
		});
	}

	#runFfmpeg(args, options = {}) {
		return this.#spawn(
			this.#ffmpegPath,
			['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', this.#threads, ...args],
			options
		);
	}

	async #withTempJob(inputs, outputExt, task, options = {}) {
		const specs = inputs.map(({ input, ext = 'tmp', prefix = 'in' }) => ({
			input,
			ext: assertExt(ext),
			prefix,
			isPath: validateInput(input),
		}));

		const safeOutExt = assertExt(outputExt);
		const { signal, outputPath: customOut, returnPath = false } = options;

		return this.#enqueue(async () => {
			const id = randomUUID();
			const paths = specs.map(spec =>
				spec.isPath
					? spec.input
					: join(tmpdir(), `${temp_prfx}${spec.prefix}_${id}.${spec.ext}`)
			);

			const outPath = customOut ?? join(tmpdir(), `${temp_prfx}out_${id}.${safeOutExt}`);
			let keepOutput = returnPath || Boolean(customOut);

			try {
				const writes = [];
				for (let i = 0; i < specs.length; i++) {
					if (!specs[i].isPath) writes.push(writeFile(paths[i], specs[i].input));
				}

				if (writes.length) await Promise.all(writes);

				const result = await task(paths, outPath);
				if (result !== undefined) {
					keepOutput = false;
					return result;
				}

				return keepOutput ? outPath : await readFile(outPath);
			} catch (err) {
				keepOutput = false;
				throw err;
			} finally {
				const removals = [];
				for (let i = 0; i < specs.length; i++) {
					if (!specs[i].isPath) removals.push(unlink(paths[i]));
				}

				if (!keepOutput) removals.push(unlink(outPath));
				if (removals.length) await Promise.allSettled(removals);
			}
		}, signal);
	}

	#process(input, inputExt, outputExt, buildArgs, options = {}) {
		const timeoutMs = options.timeoutMs ?? this.#defaultTimeout;
		return this.#withTempJob(
			[{ input, ext: inputExt }],
			outputExt,
			async ([inPath], outPath) => {
				await this.#runFfmpeg(buildArgs(inPath, outPath), {
					timeoutMs,
					signal: options.signal,
				});
			},
			options
		);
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
							name.startsWith(`${temp_prfx}in_`) ||
							name.startsWith(`${temp_prfx}out_`)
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

			item.reject(makeError('FFmpeg engine shutting down', 'FFMPEG_SHUTDOWN'));
		}

		for (const child of this.#children) {
			try {
				child.kill('SIGKILL');
			} catch {}
		}
		this.#children.clear();
	}

	async probe(input, options = {}) {
		const isPath = validateInput(input, 'ffprobe');
		const inPath = isPath ? input : join(tmpdir(), `${temp_prfx}in_${randomUUID()}.tmp`);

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

	toVoice(input, options = {}) {
		return this.#process(
			input,
			'tmp',
			'ogg',
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-vn',
				'-sn',
				'-dn',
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

	toSticker(input, isAnimated = false, options = {}) {
		if (isAnimated) {
			const maxSec = Math.min(3, Math.max(0.1, Number(options.duration) || 3));
			const timeoutMs = options.timeoutMs ?? 90_000;

			return this.#withTempJob(
				[{ input, ext: 'tmp' }],
				'webm',
				async ([inPath], outPath) => {
					for (const pass of anim_stc_passes) {
						await this.#runFfmpeg(
							[
								'-y',
								'-i',
								inPath,
								'-t',
								String(maxSec),
								'-an',
								'-sn',
								'-dn',
								'-c:v',
								'libvpx-vp9',
								'-pix_fmt',
								'yuva420p',
								'-vf',
								`fps=${pass.fps},scale='if(gt(iw,ih),512,-2)':'if(gt(iw,ih),-2,512)'`,
								'-deadline',
								'good',
								'-cpu-used',
								String(pass.cpuUsed),
								'-row-mt',
								'1',
								'-crf',
								String(pass.crf),
								'-b:v',
								pass.bitrate,
								'-maxrate',
								pass.maxrate,
								'-bufsize',
								pass.bufsize,
								'-auto-alt-ref',
								'0',
								outPath,
							],
							{ timeoutMs, signal: options.signal }
						);
						if ((await stat(outPath)).size <= 256 * 1024) break;
					}
				},
				options
			);
		}

		const timeoutMs = options.timeoutMs ?? 30_000;
		return this.#withTempJob(
			[{ input, ext: 'tmp' }],
			'webp',
			async ([inPath], outPath) => {
				for (const quality of static_stc_q) {
					await this.#runFfmpeg(
						[
							'-y',
							'-i',
							inPath,
							'-frames:v',
							'1',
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
						{ timeoutMs, signal: options.signal }
					);
					if ((await stat(outPath)).size <= 512 * 1024) break;
				}
			},
			options
		);
	}

	toTelescope(input, options = {}) {
		const size = Math.min(
			640,
			Math.max(128, Math.round((Number(options.size) || 384) / 2) * 2)
		);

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
				`crop=w='min(iw,ih)':h='min(iw,ih)',scale=${size}:${size}`,
				'-c:v',
				'libx264',
				'-profile:v',
				'main',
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

	compressVideo(input, quality = 'medium', options = {}) {
		const crf = crf_map[quality] ?? crf_map.medium;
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

	compressToSize(input, maxBytes = tgmax_bytes, options = {}) {
		const targetBytes = Math.max(64 * 1024, Number(maxBytes) || tgmax_bytes);
		const timeoutMs = options.timeoutMs ?? 240_000;

		return this.#withTempJob(
			[{ input, ext: 'mp4' }],
			'mp4',
			async ([inPath], outPath) => {
				const meta = await this.probe(inPath, { signal: options.signal });

				if (meta.duration <= 0) {
					throw makeError(
						'Cannot estimate target bitrate: unknown duration',
						'FFMPEG_PROBE_ERROR'
					);
				}

				if (
					!options.outputPath &&
					!options.returnPath &&
					meta.size > 0 &&
					meta.size <= targetBytes &&
					meta.videoCodec === 'h264' &&
					meta.format?.includes('mp4')
				) {
					return typeof input === 'string' ? readFile(inPath) : input;
				}

				const totalBps = Math.floor((targetBytes * 8 * 0.92) / meta.duration);

				if (totalBps <= 48_000) {
					throw makeError(
						'Target size is too small for this video duration',
						'FFMPEG_TARGET_TOO_SMALL'
					);
				}

				let audioBps = 0;
				if (meta.hasAudio) {
					const requested = parseBitrateBps(options.bitrate, 96_000);
					audioBps =
						totalBps <= requested + 80_000
							? totalBps <= 120_000
								? 32_000
								: 48_000
							: requested;
				}

				const videoBps = Math.max(80_000, Math.min(8_000_000, totalBps - audioBps));
				const vKbps = Math.floor(videoBps / 1000);
				const maxWidth = options.maxWidth
					? Math.max(320, Number(options.maxWidth))
					: vKbps >= 800
						? 1280
						: vKbps >= 400
							? 854
							: 640;

				const args = [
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
					options.preset ?? 'veryfast',
					'-b:v',
					`${vKbps}k`,
					'-maxrate',
					`${Math.floor(vKbps * 1.2)}k`,
					'-bufsize',
					`${vKbps * 2}k`,
				];

				if (meta.hasAudio) {
					args.push('-c:a', 'aac', '-b:a', `${Math.floor(audioBps / 1000)}k`);
					if (audioBps <= 32_000) args.push('-ac', '1');
				} else {
					args.push('-an');
				}

				args.push('-movflags', '+faststart', outPath);
				await this.#runFfmpeg(args, { timeoutMs, signal: options.signal });
			},
			options
		);
	}

	toMP3(input, bitrate = '192k', options = {}) {
		return this.#process(
			input,
			'tmp',
			'mp3',
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath, '-vn', '-c:a', 'libmp3lame'];

				args.push(
					...(!bitrate || bitrate === 'vbr' ? ['-q:a', '2'] : ['-b:a', String(bitrate)])
				);

				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	extractAudio(input, format = 'mp3', options = {}) {
		const ext = String(format).toLowerCase();
		if (!Object.hasOwn(aud_codecs, ext)) {
			throw new Error(`Unsupported audio format: ${format}`);
		}

		return this.#process(
			input,
			'tmp',
			ext,
			(inPath, outPath) => [
				'-y',
				'-i',
				inPath,
				'-vn',
				...audioOutputArgs(ext, options.bitrate),
				outPath,
			],
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	audioEffect(input, effect, options = {}) {
		const key = String(effect).toLowerCase();
		const filter = aud_fx_map[key];
		if (!filter) {
			throw new Error(`Unsupported audio effect: ${effect}`);
		}

		const ext = String(options.format ?? 'mp3').toLowerCase();
		if (!Object.hasOwn(aud_codecs, ext)) {
			throw new Error(`Unsupported audio format: ${ext}`);
		}

		const limit =
			key === 'reverse'
				? Math.min(180, Number(options.duration) || 180)
				: Number(options.duration) || 0;

		return this.#process(
			input,
			'tmp',
			ext,
			(inPath, outPath) => {
				const args = ['-y'];
				if (key === 'reverse') args.push('-t', String(limit));
				args.push('-i', inPath, '-vn');
				if (key !== 'reverse' && limit > 0) args.push('-t', String(limit));
				args.push('-af', filter, ...audioOutputArgs(ext, options.bitrate), outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	changeSpeed(input, factor = 1.5, options = {}) {
		const speed = Number(factor);
		if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
			throw new Error('Speed factor must be between 0.25 and 4');
		}

		const ext = assertExt(options.ext ?? 'mp4');
		const isAudio = Object.hasOwn(aud_codecs, ext);

		return this.#process(
			input,
			ext,
			ext,
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath];
				if (isAudio) {
					args.push(
						'-vn',
						'-af',
						buildAtempoChain(speed),
						...audioOutputArgs(ext, options.bitrate),
						outPath
					);
					return args;
				}

				args.push(
					'-vf',
					`setpts=${(1 / speed).toFixed(5)}*PTS`,
					'-af',
					buildAtempoChain(speed),
					'-c:v',
					'libx264',
					'-pix_fmt',
					'yuv420p',
					'-preset',
					options.preset ?? 'veryfast',
					'-crf',
					'24',
					'-c:a',
					'aac',
					'-b:a',
					String(options.bitrate ?? '96k')
				);

				if (ext === 'mp4' || ext === 'mov') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 120_000 }
		);
	}

	gifToMp4(input, options = {}) {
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

	toGif(input, options = {}) {
		const width = Math.min(480, Math.max(120, Number(options.width) || 320));
		const fps = Math.min(20, Math.max(5, Number(options.fps) || 12));
		const duration = Math.min(15, Math.max(1, Number(options.duration) || 10));
		const vf = `fps=${fps},scale='min(${width},iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;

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

	trim(input, start = 0, duration = null, options = {}) {
		const ext = assertExt(options.ext ?? 'mp4');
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

				if (ext === 'mp4' || ext === 'mov') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 90_000 }
		);
	}

	removeAudio(input, options = {}) {
		const ext = assertExt(options.ext ?? 'mp4');
		return this.#process(
			input,
			ext,
			ext,
			(inPath, outPath) => {
				const args = ['-y', '-i', inPath, '-c:v', 'copy', '-an'];
				if (ext === 'mp4' || ext === 'mov') args.push('-movflags', '+faststart');
				args.push(outPath);
				return args;
			},
			{ ...options, timeoutMs: options.timeoutMs ?? 30_000 }
		);
	}

	mergeAudio(videoInput, audioInput, options = {}) {
		const timeoutMs = options.timeoutMs ?? 90_000;
		return this.#withTempJob(
			[
				{ input: videoInput, ext: 'mp4', prefix: 'in_v' },
				{ input: audioInput, ext: 'tmp', prefix: 'in_a' },
			],
			'mp4',
			async ([vidPath, audPath], outPath) => {
				await this.#runFfmpeg(
					[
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
					{ timeoutMs, signal: options.signal }
				);
			},
			options
		);
	}

	getThumbnail(input, timestampSeconds = 1, options = {}) {
		const safeTs = Math.max(0, Number(timestampSeconds) || 0);
		const timeoutMs = options.timeoutMs ?? 30_000;

		return this.#withTempJob(
			[{ input, ext: 'mp4' }],
			'jpg',
			async ([inPath], outPath) => {
				const buildArgs = sec => [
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
				];

				try {
					await this.#runFfmpeg(buildArgs(safeTs), { timeoutMs, signal: options.signal });
					await stat(outPath);
				} catch (err) {
					if (safeTs === 0 || (err?.code !== 'ENOENT' && err?.code !== 'FFMPEG_EXIT')) {
						throw err;
					}

					await this.#runFfmpeg(buildArgs(0), { timeoutMs, signal: options.signal });
				}
			},
			options
		);
	}

	customRun(args, timeoutOrOptions = {}, captureStdout = true) {
		if (!Array.isArray(args)) throw new TypeError('Args must be an array');

		const opts =
			typeof timeoutOrOptions === 'number'
				? { timeoutMs: timeoutOrOptions, captureStdout }
				: { captureStdout, ...timeoutOrOptions };

		return this.#enqueue(
			() =>
				this.#runFfmpeg(args, {
					timeoutMs: opts.timeoutMs ?? this.#defaultTimeout,
					captureStdout: opts.captureStdout,
					maxStdoutBytes: opts.maxStdoutBytes,
					signal: opts.signal,
				}),
			opts.signal
		);
	}
}

export const aud_fx = Object.freeze(Object.keys(aud_fx_map));
export const ffmpeg = new FFmpegEngine();
export default ffmpeg;
