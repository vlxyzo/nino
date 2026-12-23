/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { ai, ids, interval } from '../config.js';
import { log } from './logger.js';
import { TimeUtil } from './times.js';
import { splitHtml, toTelegramHtml } from './utils.js';
import { GlobCache } from '#system/cache.js';

const openrouter_url = 'https://openrouter.ai/api/v1/chat/completions';
const hour = 60 * 60_000;
const fallback_prompt_ttl = 60_000;
const blocked = /SAFETY|PROHIBITED|BLOCKLIST|SPII|RECITATION|content_filter/i;
const vision = /vision|-vl\b|omni|gemma-3|mistral-small-3\.1|^openrouter\/free$/i;
const key_invalid = /API_KEY_INVALID|API key (not valid|expired)/i;
const per_day = /PerDay|per-day/i;

const limit = Object.freeze({
	concurrency: 3,
	queue: 30,
	perChat: 3,
	chats: 200,
	turns: 8,
	historyChars: 12_000,
	entryChars: 4_000,
	inputChars: 8_000,
	mediaBytes: 5 * 1024 * 1024,
	responseBytes: 1 * 1024 * 1024,
	attemptMs: 20_000,
	minBudgetMs: 2_000,
	maxAttempts: 12,
	maxFailCooldownMs: 5 * 60_000,
});

const hdroom = Object.freeze({
	LOW: 2048,
	MEDIUM: 6144,
	HIGH: 16384,
});

let active = 0;

const histories = GlobCache.createCache('ai-history', { maxSize: limit.chats, ttl: hour / 2 });
const cooldowns = GlobCache.createCache('ai-cooldown', { maxSize: 256, ttl: 0 });
const failCounts = GlobCache.createCache('ai-failcount', { maxSize: 128, ttl: 15 * 60_000 });
const geminiClients = new Map();
const prompts = new Map();
const promptLoading = new Map();
const keyCursors = new Map();
const chains = new Map();
const noThinking = new Set();
const waiting = [];

export class AIError extends Error {
	constructor(code, message, status = 0, retryMs = 0) {
		super(message);
		this.name = 'AIError';
		this.code = code;
		this.status = status;
		this.retryMs = retryMs;
	}
}

const clock = new Intl.DateTimeFormat('sv-SE', {
	timeZone: TimeUtil.timeZone,
	dateStyle: 'short',
	timeStyle: 'short',
});

const getGeminiClient = apiKey => {
	let client = geminiClients.get(apiKey);
	if (!client) {
		client = new GoogleGenAI({ apiKey });
		geminiClients.set(apiKey, client);
	}
	return client;
};

const withTimeout = (run, timeoutMs) => {
	const controller = new AbortController();
	let timer;

	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const err = new AIError('HTTP', 'request timed out', 408);
			controller.abort(err);
			reject(err);
		}, timeoutMs);
		timer.unref?.();
	});

	const taskPromise = Promise.resolve().then(() => run(controller.signal));
	taskPromise.catch(() => {});

	return Promise.race([taskPromise, timeoutPromise]).finally(() => {
		clearTimeout(timer);
	});
};

const readBoundedBytes = async (res, maxBytes, label = 'response') => {
	const declared = Number(res.headers.get('content-length'));

	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel();
		throw new Error(`${label} too large (${declared} bytes)`);
	}

	if (!res.body) return Buffer.alloc(0);

	const reader = res.body.getReader();
	const chunks = [];
	let total = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new Error(`${label} exceeded ${maxBytes} bytes`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	return Buffer.concat(chunks, total);
};

const loadPrompt = async name => {
	const now = Date.now();
	const cached = prompts.get(name);
	if (cached && (cached.expiresAt === 0 || cached.expiresAt > now)) {
		return cached.value;
	}

	const pending = promptLoading.get(name);
	if (pending) return pending;

	const job = (async () => {
		let prompt = '';
		try {
			if (/^[\w-]+$/.test(name)) {
				prompt = (await readFile(join(ai.prompt, `${name}.md`), 'utf8')).trim();
			}
		} catch (err) {
			log.warning(`Prompt ${name} not loaded: ${err.code ?? err.message}`);
		}

		if (prompt) {
			prompts.set(name, { value: prompt, expiresAt: 0 });
			return prompt;
		}

		if (name !== 'default') {
			return loadPrompt('default');
		}

		const fallback = 'You are a helpful assistant. Reply in the language of the user.';
		prompts.set(name, { value: fallback, expiresAt: Date.now() + fallback_prompt_ttl });
		return fallback;
	})().finally(() => {
		promptLoading.delete(name);
	});

	promptLoading.set(name, job);
	return job;
};

const oneLine = (value, max = 80) =>
	String(value ?? '')
		.replace(/[\p{Cc}\p{Zl}\p{Zp}<>]+/gu, ' ')
		.trim()
		.slice(0, max);

const isGroup = meta => Boolean(meta?.chatType?.endsWith('group'));

const runtimeContext = meta => {
	const fields = {
		chat: isGroup(meta) ? 'group' : 'private',
		chat_title: isGroup(meta) ? oneLine(meta.chatTitle) : '',
		from: oneLine(meta.username ? `${meta.name ?? ''} (@${meta.username})` : meta.name),
		is_owner: Boolean(ids.owner) && String(meta.userId) === ids.owner,
		premium: Boolean(meta.premium),
		time: `${clock.format(Date.now())} (${TimeUtil.timeZone})`,
		lang_hint: oneLine(meta.lang, 8),
	};
	const lines = Object.entries(fields)
		.filter(([, value]) => value !== '')
		.map(([key, value]) => `${key}: ${value}`);

	return `<runtime_context>\n${lines.join('\n')}\n</runtime_context>`;
};

const placeholder = mime => {
	if (mime?.startsWith('image/')) return '[image]';
	if (mime?.startsWith('audio/')) return '[voice message]';
	if (mime?.startsWith('video/')) return '[video]';
	return '[file]';
};

const parseRetryDelay = (message, details, retryAfterHeader) => {
	const detailText = `${message ?? ''} ${details ? JSON.stringify(details) : ''}`;
	if (per_day.test(detailText)) return hour;

	let seconds = Number.NaN;
	if (Array.isArray(details)) {
		const raw = details.find(d => d?.retryDelay)?.retryDelay;
		if (raw !== undefined) seconds = parseFloat(raw);
	}

	if (!Number.isFinite(seconds) && message) {
		const match =
			message.match(/retryDelay["']?\s*:\s*["']?([\d.]+)\s*s?/i) ??
			message.match(/retry\s+in\s+([\d.]+)\s*s/i);
		if (match) seconds = parseFloat(match[1]);
	}

	if (!Number.isFinite(seconds) && retryAfterHeader) {
		const asNum = parseFloat(retryAfterHeader);
		if (Number.isFinite(asNum)) {
			seconds = asNum;
		} else {
			const dateMs = Date.parse(retryAfterHeader);
			if (!Number.isNaN(dateMs)) seconds = (dateMs - Date.now()) / 1000;
		}
	}

	if (Number.isFinite(seconds) && seconds > 0) {
		return Math.min(Math.max(Math.round(seconds * 1000), 1000), hour);
	}
	return 60_000;
};

const normalizeGeminiError = err => {
	if (err instanceof AIError) return err;
	if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
		return new AIError('HTTP', 'request timed out', 408);
	}

	const status = Number(err?.status ?? err?.statusCode ?? 0) || 0;
	const message = String(err?.message ?? err?.cause?.code ?? err ?? 'unknown error').trim();
	const retryAfter =
		err?.headers?.get?.('retry-after') ?? err?.response?.headers?.get?.('retry-after');
	const retryMs = status === 429 ? parseRetryDelay(message, err?.details, retryAfter) : 0;
	return new AIError('HTTP', message, status, retryMs);
};

const emptyReply = reason =>
	new AIError(blocked.test(reason) ? 'BLOCKED' : 'HTTP', `empty reply (${reason})`);

const postJson = async (url, headers, body, timeout) => {
	let res;
	let raw;
	try {
		({ res, raw } = await withTimeout(async signal => {
			const response = await fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...headers },
				body: JSON.stringify(body),
				signal,
			});
			const bytes = await readBoundedBytes(response, limit.responseBytes, 'AI response');
			return { res: response, raw: bytes.toString('utf8') };
		}, timeout));
	} catch (err) {
		if (err instanceof AIError) throw err;
		if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
			throw new AIError('HTTP', 'request timed out', 408);
		}
		throw new AIError('HTTP', err?.cause?.code ?? err?.message ?? 'network error');
	}

	let data;
	try {
		data = JSON.parse(raw);
	} catch {}

	const error = data?.error;
	if (res.ok && data && !error) return data;

	const status = res.ok ? Number(error?.code) || 502 : res.status;
	const message =
		`${error?.message ?? `HTTP ${res.status}`} ${error?.metadata?.raw ?? ''}`.trim();
	const retryMs =
		status === 429
			? parseRetryDelay(message, error?.details, res.headers.get('retry-after'))
			: 0;
	throw new AIError('HTTP', message, status, retryMs);
};

const askGemini = async (target, req, timeout) => {
	const model = target.model.replace(/^models\//, '');
	const modern = model.startsWith('gemini-') && !/^gemini-[12]\b/.test(model);
	const config = { maxOutputTokens: ai.token };

	if (!modern) {
		Object.assign(config, { temperature: ai.temperature, topP: ai.topP, topK: ai.topK });
	} else if (!noThinking.has(model)) {
		const rawThinking = String(ai.thinking ?? 'MEDIUM')
			.trim()
			.toUpperCase();
		const wanted = rawThinking === 'MINIMAL' ? 'LOW' : rawThinking;
		const level = Object.hasOwn(hdroom, wanted) ? wanted : 'MEDIUM';
		config.thinkingConfig = { thinkingLevel: level };
		config.maxOutputTokens += hdroom[level];
	}

	const client = getGeminiClient(target.key);
	const systemInstruction = req.system ? { parts: [{ text: req.system }] } : undefined;
	const startedAt = Date.now();

	const contents = req.history.map((text, i) => ({
		role: i % 2 ? 'model' : 'user',
		parts: [{ text }],
	}));

	const parts = [{ text: req.input || placeholder(req.media.mimeType) }];
	if (req.media) parts.unshift({ inlineData: req.media });
	contents.push({ role: 'user', parts });

	let data;
	try {
		data = await withTimeout(
			signal =>
				client.models.generateContent({
					model,
					contents,
					config: {
						...config,
						...(systemInstruction ? { systemInstruction } : {}),
						abortSignal: signal,
					},
				}),
			timeout
		);
	} catch (rawErr) {
		const err = normalizeGeminiError(rawErr);
		if (err.status !== 400 || !config.thinkingConfig || !/thinking/i.test(err.message)) {
			throw err;
		}
		noThinking.add(model);

		const remaining = timeout - (Date.now() - startedAt);
		if (remaining < limit.minBudgetMs) throw err;
		return askGemini(target, req, remaining);
	}

	const choice = data?.candidates?.[0];
	const text = choice?.content?.parts
		?.map(part => (part.thought ? '' : (part.text ?? '')))
		.join('')
		.trim();

	if (text) return text;
	throw emptyReply(data?.promptFeedback?.blockReason ?? choice?.finishReason ?? 'no candidates');
};

const askOpenRouter = async (target, req, timeout) => {
	let content = req.input;
	if (req.media) {
		const { mimeType, data } = req.media;
		content =
			mimeType.startsWith('image/') && vision.test(target.model)
				? [
						{ type: 'text', text: req.input || placeholder(mimeType) },
						{
							type: 'image_url',
							image_url: { url: `data:${mimeType};base64,${data}` },
						},
					]
				: `${req.input}\n${placeholder(mimeType)}`.trim();
	}

	const messages = req.history.map((text, i) => ({
		role: i % 2 ? 'assistant' : 'user',
		content: text,
	}));
	if (req.system) messages.unshift({ role: 'system', content: req.system });
	messages.push({ role: 'user', content });

	const data = await postJson(
		openrouter_url,
		{ authorization: `Bearer ${target.key}` },
		{
			model: target.model,
			messages,
			max_tokens: ai.token,
			temperature: ai.temperature,
			top_p: ai.topP,
			top_k: ai.topK,
			reasoning: { exclude: true },
		},
		timeout
	);

	const choice = data.choices?.[0];
	const text = choice?.message?.content?.replace(/^\s*<think>[\s\S]*?<\/think>/i, '').trim();

	if (text) return text;
	throw emptyReply(choice?.finish_reason ?? 'no choices');
};

function* targets() {
	for (const { provider, models, apiKeys } of ai.providers) {
		const len = apiKeys.length;
		if (!len) continue;
		const start = (keyCursors.get(provider) ?? 0) % len;
		keyCursors.set(provider, (start + 1) % len);

		for (const model of models) {
			for (let offset = 0; offset < len; offset++) {
				const i = (start + offset) % len;
				yield {
					provider,
					model,
					key: apiKeys[i],
					keyId: `${provider}#${i + 1}`,
				};
			}
		}
	}
}

const cool = (id, ms) => {
	const safeMs = Math.max(1000, Math.round(ms));
	cooldowns.set(id, Date.now() + safeMs, safeMs);
};

const getCooldownLeft = id => {
	const until = cooldowns.get(id);
	if (!until) return 0;
	const left = until - Date.now();
	if (left <= 0) {
		cooldowns.delete(id);
		return 0;
	}
	return left;
};

const penalize = ({ status, message, retryMs }, { provider, model, keyId }, budget) => {
	const pair = `${keyId}:${model}`;

	if (status === 401 || status === 402 || key_invalid.test(message)) {
		cool(keyId, hour);
		log.error(`AI key ${keyId} rejected, paused for 1 hour`);
	} else if (status === 403) {
		cool(pair, hour);
	} else if (status === 404) {
		cool(model, 6 * hour);
		log.warning(`AI model ${model} is gone, remove it from .env`);
	} else if (status === 429) {
		const isOrDaily = provider === 'openrouter' && message.includes('free-models-per-day');
		cool(isOrDaily ? keyId : pair, retryMs || 60_000);
	} else if (status >= 500 || (status === 408 && budget >= limit.attemptMs / 2)) {
		const count = (failCounts.get(model) ?? 0) + 1;
		failCounts.set(model, count);
		const backoff = Math.min(30_000 * 2 ** (count - 1), limit.maxFailCooldownMs);
		cool(model, backoff);
	}
};

const rotate = async (req, deadline) => {
	let last;
	let attempts = 0;
	let shortestRetry = Infinity;

	for (const target of targets()) {
		if (attempts >= limit.maxAttempts) break;

		const now = Date.now();
		const budget = Math.min(limit.attemptMs, deadline - now);
		if (budget < limit.minBudgetMs) break;

		const { provider, model, keyId } = target;
		const activeCooldown = Math.max(
			getCooldownLeft(keyId),
			getCooldownLeft(model),
			getCooldownLeft(`${keyId}:${model}`)
		);
		if (activeCooldown > 0) {
			if (activeCooldown < shortestRetry) shortestRetry = activeCooldown;
			continue;
		}

		attempts++;

		try {
			const send = provider === 'gemini' ? askGemini : askOpenRouter;
			const text = await send(target, req, budget);
			failCounts.delete(model);
			return { text, provider, model };
		} catch (err) {
			if (err.code === 'BLOCKED') throw err;
			last = err;
			penalize(err, target, budget);
			log.warning(
				`AI ${model} (${keyId}) ${err.status || ''} ${String(err.message).slice(0, 160)}`
			);
		}
	}

	if (Date.now() > deadline - limit.minBudgetMs) {
		throw new AIError('TIMEOUT', 'AI took too long');
	}

	const retryMs = Number.isFinite(shortestRetry) ? shortestRetry : 0;
	throw new AIError(
		'UNAVAILABLE',
		last?.message ?? 'every model is cooling down',
		last?.status ?? 0,
		retryMs
	);
};

const acquire = deadline => {
	if (active < limit.concurrency) {
		active++;
		return Promise.resolve();
	}
	if (waiting.length >= limit.queue) {
		return Promise.reject(new AIError('BUSY', 'AI queue is full'));
	}

	const waitMs = deadline - Date.now() - limit.minBudgetMs;
	if (waitMs <= 0) {
		return Promise.reject(new AIError('TIMEOUT', 'waited too long in queue'));
	}

	return new Promise((resolve, reject) => {
		const entry = { resolve, reject, timer: null };
		entry.timer = setTimeout(() => {
			const idx = waiting.indexOf(entry);
			if (idx !== -1) waiting.splice(idx, 1);
			reject(new AIError('TIMEOUT', 'waited too long in queue'));
		}, waitMs);
		entry.timer.unref?.();
		waiting.push(entry);
	});
};

const release = () => {
	const next = waiting.shift();
	if (next) {
		clearTimeout(next.timer);
		next.resolve();
	} else {
		active = Math.max(0, active - 1);
	}
};

const inOrder = (id, task) => {
	const chain = chains.get(id) ?? { tail: Promise.resolve(), size: 0 };
	if (chain.size >= limit.perChat) {
		return Promise.reject(new AIError('BUSY', 'still answering this chat'));
	}

	chain.size++;
	chains.set(id, chain);

	const run = chain.tail.then(task);
	chain.tail = run
		.catch(() => {})
		.then(() => {
			if (--chain.size === 0) chains.delete(id);
		});
	return run;
};

const remember = (id, input, reply) => {
	const history = histories.get(id) ?? [];
	const next = [...history, input.slice(0, limit.entryChars), reply.slice(0, limit.entryChars)];
	let size = next.reduce((total, text) => total + text.length, 0);

	while (next.length > limit.turns * 2 || (next.length > 2 && size > limit.historyChars)) {
		const [user, model] = next.splice(0, 2);
		size -= user.length + model.length;
	}
	histories.set(id, next);
};

export const ask = async options => {
	const { chatId, persona = 'nino', system, meta, quoted, raw = false } = options;
	const text = String(options.text ?? '')
		.trim()
		.slice(0, limit.inputChars);
	const media = options.media;

	if (!ai.providers.length) throw new AIError('NO_PROVIDER', 'no AI key or model configured');
	if (!text && !media) throw new AIError('BAD_INPUT', 'nothing to answer');
	if (
		media &&
		!(
			Buffer.isBuffer(media.data) &&
			media.data.length > 0 &&
			media.data.length <= limit.mediaBytes &&
			typeof media.mimeType === 'string' &&
			media.mimeType.length > 0
		)
	) {
		throw new AIError('MEDIA_TOO_LARGE', 'media is missing or larger than the limit');
	}

	const id = chatId === undefined || chatId === null ? null : String(chatId);
	const deadline = Date.now() + (Number(interval.maxTimeout) || 60_000);

	const task = async () => {
		await acquire(deadline);
		try {
			if (Date.now() > deadline - limit.minBudgetMs) {
				throw new AIError('TIMEOUT', 'waited too long in queue');
			}

			const history = (id && ai.useHistory && histories.get(id)) || [];
			let input = isGroup(meta) && meta.name ? `${oneLine(meta.name, 40)}: ${text}` : text;
			if (quoted?.text) {
				const who = oneLine(quoted.name, 40) || 'someone';
				input = `[replying to ${who}: "${oneLine(quoted.text, 500)}"]\n${input}`;
			}
			const tagged = media ? `${input}\n${placeholder(media.mimeType)}`.trim() : input;

			let instructions = system ?? (await loadPrompt(persona));
			if (meta) instructions += `\n\n${runtimeContext(meta)}`;

			const attach = media && ai.media;
			let mediaPayload = attach
				? { mimeType: media.mimeType, data: media.data.toString('base64') }
				: null;

			const reply = await rotate(
				{
					system: instructions,
					history,
					input: attach ? input : tagged,
					media: mediaPayload,
				},
				deadline
			);

			mediaPayload = null;

			const output = raw
				? reply.text
				: toTelegramHtml(reply.text.replace(/^\s*(?:nino|cel(?:estia)?)\s*:\s*/i, ''));
			if (!output) throw new AIError('UNAVAILABLE', 'empty reply after cleanup');
			if (id && ai.useHistory) remember(id, tagged, output);

			return { ...reply, text: output, chunks: raw ? [output] : splitHtml(output) };
		} finally {
			release();
		}
	};

	return id ? inOrder(id, task) : task();
};

const describeQuoted = msg => {
	if (!msg) return '';
	if (msg.text) return msg.text;
	if (msg.caption) return msg.caption;
	if (msg.sticker) return msg.sticker.emoji ? `[sticker ${msg.sticker.emoji}]` : '[sticker]';
	if (msg.photo) return '[image]';
	if (msg.voice || msg.audio) return '[voice message]';
	if (msg.video || msg.video_note || msg.animation) return '[video]';
	if (msg.document) return '[file]';
	return '';
};

export const fromTelegram = ({ chat = {}, from = {}, message }) => {
	const reply = message?.reply_to_message;
	const quoted = describeQuoted(reply);

	return {
		chatId: message?.is_topic_message ? `${chat.id}:${message.message_thread_id}` : chat.id,
		meta: {
			chatType: chat.type,
			chatTitle: chat.title,
			userId: from.id,
			name: from.first_name,
			username: from.username,
			lang: from.language_code,
		},
		quoted: quoted ? { name: reply.from?.first_name, text: quoted } : undefined,
	};
};

export const loadMedia = async (url, mimeType) => {
	let res;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
	} catch (err) {
		throw new AIError(
			'MEDIA_TOO_LARGE',
			`cannot fetch media (${err?.cause?.code ?? err.message})`
		);
	}

	if (!res.ok) {
		await res.body?.cancel();
		throw new AIError('MEDIA_TOO_LARGE', `cannot load media (HTTP ${res.status})`);
	}

	try {
		const data = await readBoundedBytes(res, limit.mediaBytes, 'media');
		if (!data.length) throw new AIError('MEDIA_TOO_LARGE', 'media is empty');
		const resolvedMime =
			mimeType ||
			res.headers.get('content-type')?.split(';')[0]?.trim() ||
			'application/octet-stream';
		return { mimeType: resolvedMime, data };
	} catch (err) {
		if (err instanceof AIError) throw err;
		throw new AIError('MEDIA_TOO_LARGE', err.message);
	}
};

export const getAIStats = () => ({
	active,
	queued: waiting.length,
	chats: histories.size,
	activeChains: chains.size,
	cooling: cooldowns.size,
	geminiClients: geminiClients.size,
	noThinking: [...noThinking],
});

export const resetCooldowns = () => {
	cooldowns.clear();
	failCounts.clear();
	noThinking.clear();
};

export const resetHistory = chatId => histories.delete(String(chatId));

export const reloadPrompts = () => {
	prompts.clear();
	promptLoading.clear();
};

export const shutdownAI = () => {
	while (waiting.length > 0) {
		const entry = waiting.shift();
		clearTimeout(entry.timer);
		entry.reject(new AIError('SHUTDOWN', 'AI engine shutting down'));
	}

	geminiClients.clear();
	cooldowns.clear();
	failCounts.clear();
	keyCursors.clear();
	promptLoading.clear();
};
