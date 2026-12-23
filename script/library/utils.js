/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import https from 'node:https';
import { basename } from 'node:path';
import { bot } from '../config.js';
import { TimeUtil } from './times.js';
import { GlobCache } from '#system/cache.js';

const state_inactive = Object.freeze({
	active: false,
	remainingMs: 0,
	remainingText: '0s',
	expiresAt: 0,
});

const maxResBytes = 2 * 1024 * 1024;
const tgAgent = new https.Agent({
	keepAlive: true,
	keepAliveMsecs: 30_000,
	maxSockets: 16,
	maxFreeSockets: 4,
	family: 4,
});

const html_entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const html_code_re =
	/```(?:([\w+#.-]{0,20})[^\S\n]*\n)?([\s\S]*?)(?:```|$)|<pre[^>]*>\s*(?:<code(?:\s+class="language-([\w+#.-]{1,20})")?[^>]*>)?([\s\S]*?)(?:<\/code>\s*)?(?:<\/pre>|$)|<code[^>]*>([\s\S]*?)<\/code>|`([^`\n]+)`/gi;
const html_allowed_re = /^(b|strong|i|em|u|ins|s|strike|del|a|blockquote|tg-spoiler)$/;
const html_dropped_re = /^(p|div|span|ul|ol|li|h[1-6]|html|body|hr)$/;
const escapeHtmlAll = text => text.replace(/[&<>]/g, char => html_entities[char]);
const escapeHtmlText = text =>
	text.replace(
		/&(?!(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);)|[<>]/gi,
		char => html_entities[char]
	);
const preBlock = (lang, body) =>
	lang ? `<pre><code class="language-${lang}">${body}</code></pre>` : `<pre>${body}</pre>`;

function levDistance(strA, strB) {
	if (strA === strB) return 0;
	if (!strA.length) return strB.length;
	if (!strB.length) return strA.length;

	const [a, b] = strA.length >= strB.length ? [strA, strB] : [strB, strA];
	const bLen = b.length;
	const ArrayType = a.length > 65_535 ? Uint32Array : Uint16Array;

	let prev = new ArrayType(bLen + 1);
	let curr = new ArrayType(bLen + 1);

	for (let j = 0; j <= bLen; j++) prev[j] = j;

	for (let i = 1; i <= a.length; i++) {
		curr[0] = i;
		const aChar = a.charCodeAt(i - 1);

		for (let j = 1; j <= bLen; j++) {
			const cost = aChar === b.charCodeAt(j - 1) ? 0 : 1;
			const del = prev[j] + 1;
			const ins = curr[j - 1] + 1;
			const sub = prev[j - 1] + cost;
			curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
		}

		[prev, curr] = [curr, prev];
	}

	return prev[bLen];
}

function itrtPlug(pluginsCollection) {
	if (!pluginsCollection) return [];
	if (pluginsCollection instanceof Map) return pluginsCollection.values();
	if (pluginsCollection instanceof Set || Array.isArray(pluginsCollection)) {
		return pluginsCollection;
	}
	if (typeof pluginsCollection === 'object') {
		return Object.values(pluginsCollection);
	}
	return [];
}

function multiValue(value, fallback = 'file') {
	const cleaned = String(value ?? fallback)
		.replace(/["\\\r\n]/g, '_')
		.trim();
	return cleaned || fallback;
}

function writeChunk(req, chunk, isAborted) {
	return new Promise((resolve, reject) => {
		if (isAborted() || req.destroyed) {
			resolve(false);
			return;
		}

		if (req.write(chunk)) {
			resolve(true);
			return;
		}

		const cleanup = () => {
			req.off('drain', onDrain);
			req.off('error', onError);
			req.off('close', onClose);
		};

		const onDrain = () => {
			cleanup();
			resolve(!isAborted() && !req.destroyed);
		};

		const onError = err => {
			cleanup();
			reject(err);
		};

		const onClose = () => {
			cleanup();
			resolve(false);
		};

		req.once('drain', onDrain);
		req.once('error', onError);
		req.once('close', onClose);
	});
}

export function toTelegramHtml(input) {
	const blocks = [];
	const stash = html => `\0${blocks.push(html) - 1}\0`;
	const source = String(input ?? '')
		.replaceAll('\0', '')
		.replace(html_code_re, (_, fenceLang, fence, preLang, pre, code, tick) => {
			if (fence !== undefined) {
				return stash(preBlock(fenceLang, escapeHtmlAll(fence.replace(/\n$/, ''))));
			}
			if (pre !== undefined) return stash(preBlock(preLang, escapeHtmlText(pre)));
			return stash(
				`<code>${code === undefined ? escapeHtmlAll(tick) : escapeHtmlText(code)}</code>`
			);
		})

		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(?:p|div|li|h[1-6])>/gi, '\n')
		.replace(/<li[^>]*>/gi, '- ')
		.replace(/^#{1,6}[^\S\n]+(.+)$/gm, '<b>$1</b>')
		.replace(/(?<![\w*])\*\*(?=\S)([^\n]+?)(?<=\S)\*\*(?![\w*])/g, '<b>$1</b>')
		.replace(
			/\[([^\]\n]+)\]\((https?:\/\/[^\s)<>]+)\)/g,
			(_, label, url) => `<a href="${url.replaceAll('"', '&quot;')}">${label}</a>`
		);

	const open = [];
	let out = '';

	source.split(/(<\/?[a-z][\w-]*(?:\s[^<>]*)?>)/i).forEach((part, i) => {
		if (i % 2 === 0) {
			out += escapeHtmlText(part);
			return;
		}

		const [, slash, rawName, attrs] = part.match(/^<(\/?)([\w-]+)([^>]*)>$/);
		const name = rawName.toLowerCase();

		if (html_dropped_re.test(name)) return;
		if (
			!html_allowed_re.test(name) ||
			(attrs.trim() && name !== 'a' && name !== 'blockquote')
		) {
			out += escapeHtmlText(part);
			return;
		}

		if (slash) {
			const at = open.lastIndexOf(name);
			if (at === -1) return;
			while (open.length > at) out += `</${open.pop()}>`;
			return;
		}

		if (name === 'a') {
			const hrefMatch = attrs.match(
				/href\s*=\s*(?:"((?:https?|tg):[^"]*)"|'((?:https?|tg):[^']*)')/i
			);
			const href = hrefMatch?.[1] ?? hrefMatch?.[2];
			if (!href) return;
			out += `<a href="${escapeHtmlText(href).replaceAll('"', '&quot;')}">`;
		} else {
			out += `<${name}>`;
		}

		open.push(name);
	});

	while (open.length) out += `</${open.pop()}>`;

	return out
		.replace(/\n{3,}/g, '\n\n')
		.trim()
		.replace(/\0(\d+)\0/g, (_, i) => blocks[i]);
}

export function splitHtml(html, limit = 4096) {
	const source = String(html ?? '');
	if (source.length <= limit) return [source];

	const parts = [];
	const open = [];
	const closers = () => open.reduceRight((all, tag) => `${all}</${tag.name}>`, '');
	const maxText = Math.max(1, Math.min(1000, Math.floor(limit / 2)));
	const tokenRe = new RegExp(`<[^<>]+>|&[#\\w]{1,8};|[^<&\\n]{1,${maxText}}\\n?|\\n|[<&]`, 'g');
	let chunk = '';
	let reopened = 0;

	for (const [token] of source.matchAll(tokenRe)) {
		const [, slash, rawName] = token.match(/^<(\/?)([\w-]+)/) ?? [];
		const name = rawName?.toLowerCase();
		const reserve = name && !slash ? name.length + 3 : 0;
		const size = chunk.length + token.length + reserve + closers().length;

		if (!slash && size > limit && chunk.length > reopened) {
			parts.push(chunk + closers());
			chunk = open.map(tag => tag.raw).join('');
			reopened = chunk.length;
		}
		chunk += token;

		if (slash) {
			const at = open.findLastIndex(tag => tag.name === name);
			if (at !== -1) open.length = at;
		} else if (name) {
			open.push({ name, raw: token });
		}
	}

	if (chunk.length > reopened) parts.push(chunk + closers());
	return parts.filter(part => part.replace(/<[^<>]+>/g, '').trim());
}

export function closeTgAgent() {
	tgAgent.destroy();
}

export function getSimilarity(strA, strB) {
	const a = String(strA ?? '')
		.toLowerCase()
		.trim();
	const b = String(strB ?? '')
		.toLowerCase()
		.trim();

	if (!a || !b) return 0;
	if (a === b) return 100;

	const maxLen = Math.max(a.length, b.length);
	const distance = levDistance(a, b);
	return Math.round(((maxLen - distance) / maxLen) * 100);
}

export function findDym(input, pluginsMap, threshold = 60, options = {}) {
	if (typeof input !== 'string' || !pluginsMap) {
		return null;
	}

	const normalizedInput = input.toLowerCase().trim();
	const inputLen = normalizedInput.length;
	if (inputLen < 2) return null;

	const { isOwner = false } = options;
	const checkedPlugins = new Set();

	let bestMatch = null;
	let highestPercent = 0;

	for (const plugin of itrtPlug(pluginsMap)) {
		if (!plugin || typeof plugin !== 'object' || checkedPlugins.has(plugin)) continue;
		checkedPlugins.add(plugin);

		if (plugin.disabled) continue;
		if (plugin.ownerOnly && !isOwner) continue;

		const candidates = new Set();
		for (const field of [plugin.command, plugin.alias, plugin.name, plugin.help]) {
			if (!field || field instanceof RegExp) continue;
			const items = Array.isArray(field) ? field : [field];
			for (const item of items) {
				if (typeof item === 'string') {
					const normalized = item.toLowerCase().trim();
					if (!normalized || (field === plugin.help && /\s/.test(normalized))) continue;
					candidates.add(normalized);
				}
			}
		}

		for (const cmd of candidates) {
			const cmdLen = cmd.length;
			const maxLen = Math.max(inputLen, cmdLen);
			const maxPossiblePercent = Math.round((Math.min(inputLen, cmdLen) / maxLen) * 100);

			if (maxPossiblePercent < threshold || maxPossiblePercent < highestPercent) {
				continue;
			}

			const distance = levDistance(normalizedInput, cmd);
			const percent = Math.round(((maxLen - distance) / maxLen) * 100);

			if (percent > highestPercent) {
				highestPercent = percent;
				bestMatch = cmd;
				if (highestPercent === 100) {
					return { command: bestMatch, similarity: '100%' };
				}
			}
		}
	}

	return bestMatch && highestPercent >= threshold
		? { command: bestMatch, similarity: `${highestPercent}%` }
		: null;
}

export function makeCd(name, options = {}) {
	const cache = GlobCache.createCache(name, {
		maxSize: options.maxSize ?? 50_000,
		ttl: 0,
		sweepInterval: options.sweepInterval ?? 60_000,
	});

	return {
		check(key) {
			if (key == null || key === '') return { ...state_inactive };

			const k = String(key);
			const expiresAt = cache.get(k);
			if (!expiresAt) return { ...state_inactive };

			const remainingMs = expiresAt - Date.now();
			if (remainingMs <= 0) {
				cache.delete(k);
				return { ...state_inactive };
			}

			return {
				active: true,
				remainingMs,
				remainingText: TimeUtil.shortClock(remainingMs),
				expiresAt,
			};
		},

		set(key, duration) {
			if (key == null || key === '') return 0;
			const durationMs = TimeUtil.parseDuration(duration, 0);
			if (durationMs <= 0) return 0;

			const expiresAt = Date.now() + durationMs;
			cache.set(String(key), expiresAt, durationMs);
			return expiresAt;
		},

		consume(key, duration) {
			if (key == null || key === '') {
				return { ok: true, ...state_inactive };
			}

			const status = this.check(key);
			if (status.active) {
				return { ok: false, ...status };
			}

			const expiresAt = this.set(key, duration);
			return { ok: true, ...state_inactive, expiresAt };
		},

		delete(key) {
			if (key == null || key === '') return false;
			return cache.delete(String(key));
		},

		clear() {
			cache.clear();
		},
	};
}

export function getMime(ext, fallback = 'image/jpeg') {
	const raw = String(ext ?? '')
		.trim()
		.toLowerCase();
	if (!raw) return fallback;
	const cleanExt = raw.includes('.') ? raw.slice(raw.lastIndexOf('.')) : `.${raw}`;

	switch (cleanExt) {
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg';
		case '.png':
			return 'image/png';
		case '.webp':
			return 'image/webp';
		case '.avif':
			return 'image/avif';
		case '.gif':
			return 'image/gif';
		case '.svg':
			return 'image/svg+xml';
		case '.mp4':
			return 'video/mp4';
		case '.webm':
			return 'video/webm';
		case '.mov':
			return 'video/quicktime';
		case '.mkv':
			return 'video/x-matroska';
		case '.mp3':
			return 'audio/mpeg';
		case '.ogg':
		case '.opus':
			return 'audio/ogg';
		case '.wav':
			return 'audio/wav';
		case '.flac':
			return 'audio/flac';
		case '.aac':
			return 'audio/aac';
		case '.m4a':
			return 'audio/mp4';
		case '.pdf':
			return 'application/pdf';
		case '.zip':
			return 'application/zip';
		case '.json':
			return 'application/json; charset=utf-8';
		case '.csv':
			return 'text/csv; charset=utf-8';
		case '.txt':
		case '.md':
			return 'text/plain; charset=utf-8';
		default:
			return fallback;
	}
}

export async function postTgMulti({
	token = bot?.token,
	method,
	fields = {},
	files = [],
	timeoutMs = 20_000,
	signal,
}) {
	if (!token) throw new Error('Telegram bot token is missing');
	if (!method) throw new Error('Telegram API method is required');
	if (signal?.aborted) throw signal.reason ?? new Error('Upload aborted');

	const boundary = `----NinoBoundary${randomBytes(8).toString('hex')}`;
	const crlf = Buffer.from('\r\n', 'utf8');
	const footer = Buffer.from(`--${boundary}--\r\n`, 'utf8');
	const parts = [];
	let totalLength = footer.length;

	for (const [key, val] of Object.entries(fields)) {
		if (val === undefined || val === null) continue;
		const safeKey = multiValue(key, 'field');
		const textVal = typeof val === 'object' ? JSON.stringify(val) : String(val);
		const buf = Buffer.from(
			`--${boundary}\r\n` +
				`Content-Disposition: form-data; name="${safeKey}"\r\n\r\n` +
				`${textVal}\r\n`,
			'utf8'
		);
		parts.push({ type: 'buffer', data: buf });
		totalLength += buf.length;
	}

	for (const file of files) {
		const hasPath = typeof file?.path === 'string' && file.path.length > 0;
		const isBuf = Buffer.isBuffer(file?.buffer) || ArrayBuffer.isView(file?.buffer);
		if (!hasPath && !isBuf) continue;

		const safeField = multiValue(file.field, 'file');
		const safeFilename = multiValue(
			file.filename || (hasPath ? basename(file.path) : ''),
			'upload.bin'
		);
		const resolvedMime =
			String(file.mimeType || getMime(safeFilename, 'application/octet-stream'))
				.replace(/[\r\n]+/g, ' ')
				.trim() || 'application/octet-stream';
		const header = Buffer.from(
			`--${boundary}\r\n` +
				`Content-Disposition: form-data; name="${safeField}"; filename="${safeFilename}"\r\n` +
				`Content-Type: ${resolvedMime}\r\n\r\n`,
			'utf8'
		);

		parts.push({ type: 'buffer', data: header });
		totalLength += header.length;

		if (hasPath) {
			const info = await stat(file.path);
			parts.push({ type: 'file', path: file.path });
			totalLength += info.size;
		} else {
			const data = Buffer.isBuffer(file.buffer)
				? file.buffer
				: Buffer.from(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength);
			parts.push({ type: 'buffer', data });
			totalLength += data.length;
		}

		parts.push({ type: 'buffer', data: crlf });
		totalLength += crlf.length;
	}

	parts.push({ type: 'buffer', data: footer });

	if (signal?.aborted) throw signal.reason ?? new Error('Upload aborted');

	return new Promise((resolve, reject) => {
		let settled = false;
		let activeStream = null;
		let req = null;

		const cleanup = () => {
			if (signal && onAbort) signal.removeEventListener('abort', onAbort);
			if (activeStream) {
				activeStream.destroy();
				activeStream = null;
			}
			if (req && !req.writableEnded && !req.destroyed) {
				req.destroy();
			}
		};

		const fail = err => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		req = https.request(
			{
				hostname: 'api.telegram.org',
				port: 443,
				path: `/bot${token}/${method}`,
				method: 'POST',
				agent: tgAgent,
				headers: {
					'Content-Type': `multipart/form-data; boundary=${boundary}`,
					'Content-Length': totalLength,
				},
			},
			res => {
				const resChunks = [];
				let resBytes = 0;

				res.on('data', chunk => {
					if (settled) return;
					resBytes += chunk.length;
					if (resBytes > maxResBytes) {
						req.destroy();
						fail(new Error(`Telegram response exceeded ${maxResBytes} bytes`));
						return;
					}
					resChunks.push(chunk);
				});

				res.on('error', fail);

				res.on('end', () => {
					if (settled) return;
					const rawBody = Buffer.concat(resChunks).toString('utf8');
					try {
						const parsed = JSON.parse(rawBody);
						if (parsed.ok) {
							settled = true;
							cleanup();
							resolve(parsed.result);
						} else {
							const apiErr = new Error(
								parsed.description ||
									`Telegram API error ${parsed.error_code ?? res.statusCode}`
							);
							apiErr.code = parsed.error_code ?? res.statusCode;
							if (parsed.parameters?.retry_after) {
								apiErr.retryAfter = parsed.parameters.retry_after;
							}
							fail(apiErr);
						}
					} catch (err) {
						fail(
							new Error(
								`Invalid Telegram response (HTTP ${res.statusCode ?? 'UNKNOWN'}): ${err.message}`
							)
						);
					}
				});
			}
		);

		const onAbort = signal
			? () => {
					const err = signal.reason ?? new Error('Upload aborted');
					req.destroy(err);
					fail(err);
				}
			: null;

		if (signal && onAbort) {
			signal.addEventListener('abort', onAbort, { once: true });
		}

		req.setTimeout(timeoutMs, () => {
			req.destroy(new Error(`Upload timed out after ${timeoutMs}ms`));
		});

		req.on('error', fail);

		(async () => {
			const isAborted = () => settled;
			for (const part of parts) {
				if (settled || req.destroyed) return;

				if (part.type === 'buffer') {
					const ok = await writeChunk(req, part.data, isAborted);
					if (!ok) return;
				} else {
					const stream = createReadStream(part.path, { highWaterMark: 64 * 1024 });
					activeStream = stream;
					try {
						for await (const chunk of stream) {
							if (settled || req.destroyed) return;
							const ok = await writeChunk(req, chunk, isAborted);
							if (!ok) return;
						}
					} finally {
						if (activeStream === stream) activeStream = null;
					}
				}
			}

			if (!settled && !req.destroyed) {
				req.end();
			}
		})().catch(err => {
			req.destroy(err);
			fail(err);
		});
	});
}

export function upTgMed({
	token = bot?.token,
	method,
	fields = {},
	fileField,
	fileBuffer,
	filePath,
	filename,
	mimeType,
	timeoutMs = 20_000,
	signal,
}) {
	const files =
		fileField && (fileBuffer || filePath)
			? [{ field: fileField, buffer: fileBuffer, path: filePath, filename, mimeType }]
			: [];

	return postTgMulti({
		token,
		method,
		fields,
		files,
		timeoutMs,
		signal,
	});
}

export const cmdCooldown = makeCd('cmd_cooldown', { maxSize: 50_000 });
export const awayCooldown = makeCd('owner_away_notice', { maxSize: 10_000 });
