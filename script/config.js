/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { log } from '#lib/logger.js';
import { TimeUtil } from '#lib/times.js';

const env = (key, fallback = '') => process.env[key]?.trim() || fallback;
const cleanUrl = value => {
	const cleaned = value?.trim().replace(/\/+$/, '') || '';
	return /^https?:$/.test(cleaned) ? '' : cleaned;
};
const unique = list => [...new Set(list)];

const getEnvList = prefix => {
	const re = new RegExp(`^${prefix}(\\d+)$`);
	return Object.keys(process.env)
		.filter(key => re.test(key) && process.env[key]?.trim())
		.sort((a, b) => Number(a.match(re)[1]) - Number(b.match(re)[1]))
		.map(key => process.env[key].trim());
};

const isOpenRouterKey = key => key.startsWith('sk-or-');
const isOpenRouterModel = model => model.includes('/') && !model.startsWith('models/');

const allAiKeys = getEnvList('AI_APIKEY_');
const allAiModels = getEnvList('AI_MODEL_');
const geminiConfig = {
	provider: 'gemini',
	apiKeys: unique(allAiKeys.filter(key => !isOpenRouterKey(key))),
	models: unique(allAiModels.filter(model => !isOpenRouterModel(model))),
};
const openrouterConfig = {
	provider: 'openrouter',
	apiKeys: unique(allAiKeys.filter(isOpenRouterKey)),
	models: unique(allAiModels.filter(isOpenRouterModel)),
};

const validThinking = new Set(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']);
const rawThinking = env('AI_THINKING', 'MEDIUM').toUpperCase();
const thinking = validThinking.has(rawThinking) ? rawThinking : 'MEDIUM';

if (!validThinking.has(rawThinking)) {
	log.warning(`Invalid AI_THINKING ${rawThinking}, falling back to ${thinking}`);
}

const rawConn = env('BOT_CONN', 'polling').toLowerCase();
const connection = rawConn === 'webhook' ? 'webhook' : 'polling';

if (rawConn !== 'polling' && rawConn !== 'webhook') {
	log.warning(`Unknown BOT_CONN ${rawConn}, falling back to polling`);
}

const rawPort = env('PORT');
const parsedPort = Number(rawPort || '3000');
const isValidPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535;
const port = isValidPort ? parsedPort : 3000;

if (rawPort && !isValidPort) {
	log.warning(`Invalid PORT ${rawPort}, falling back to ${port}`);
}

const rawTimezone = env('TIMEZONE');
if (rawTimezone && rawTimezone !== TimeUtil.timeZone) {
	log.warning(`Invalid TIMEZONE ${rawTimezone}, falling back to ${TimeUtil.timeZone}`);
}

if (!process.env.TZ) {
	process.env.TZ = TimeUtil.timeZone;
}

const sourceDir = resolve(import.meta.dirname, '..', 'source');

// -- begin configuration

export const owner = {
	name: pkg.author,
	username: 'vlxyzo',
};

export const ids = {
	channel: env('CHANNEL_ID'),
	owner: env('OWNER_ID'),
};

export const socmed = {
	channel: 'https://t.me/chvlxyzo',
	github: 'https://github.com/vlxyzo',
	instagram: 'https://instagram.com/vlztcy',
	telegram: 'https://t.me/vlxyzo',
};

export const bot = {
	name: 'Nino',
	version: pkg.version,
	token: env('BOT_TOKEN'),
	connection,
	webhookUrl: cleanUrl(process.env.WEBHOOK_URL),
	port,
};

export const setting = {
	mode: 'public',
	prefix: ['/', '!', '.'],
	cooldown: 10,
	maxWarning: 3,
	autoAi: false,
	ownerAway: false,
	maintenance: false,
	timezone: TimeUtil.timeZone,
};

export const limit = {
	user: {
		default: 10,
		premium: 100,
	},
	group: {
		default: 20,
		premium: 200,
	},
};

export const interval = {
	inactiveUser: 30,
	diskDebounce: 500,
	cloudSync: 10_000,
	activeUpdate: 5 * 60_000,
	maxTimeout: 60_000,
};

export const database = {
	url: cleanUrl(process.env.DB_URL),
	key: env('DB_KEY'),
};

export const endpoint = {
	endpoint1: cleanUrl(process.env.ENDPOINT_1),
	endpoint2: cleanUrl(process.env.ENDPOINT_2),
	endpoint3: cleanUrl(process.env.ENDPOINT_3),
};

export const endkey = {
	apikey1: env('KEY_1'),
};

export const ai = {
	gemini: geminiConfig,
	openrouter: openrouterConfig,
	providers: [geminiConfig, openrouterConfig].filter(
		p => p.apiKeys.length > 0 && p.models.length > 0
	),
	thinking,
	prompt: resolve(sourceDir, 'prompt'),
	token: 4096,
	temperature: 0.7,
	topP: 0.95,
	topK: 40,
	media: true,
	useHistory: true,
};

export const media = {
	thumbnail: resolve(sourceDir, 'media', 'thumb'),
};

// -- end of configuration

const config = {
	owner,
	ids,
	socmed,
	bot,
	setting,
	limit,
	interval,
	database,
	endpoint,
	endkey,
	ai,
	media,
};

Object.assign(globalThis, config);

if (!bot.token) {
	log.error('Bot token is missing! Please set BOT_TOKEN in your .env file');
	process.exit(1);
}

if (bot.connection === 'webhook' && !bot.webhookUrl) {
	log.error('BOT_CONN is set to webhook but WEBHOOK_URL is missing in your .env file');
	process.exit(1);
}

if (!ai.providers.length) {
	log.warning(
		'No AI API keys or models configured! Please set AI_APIKEY_* and AI_MODEL_* in your .env file'
	);
}

export default config;
