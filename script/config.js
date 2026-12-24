/**
 * Nino Project — v0.9.5-alpha
 * Author :: vlxyzo - shosuc3ll
 * License :: MIT
 * Repository :: https://github.com/vlxyzo/nino
 * Support :: https://saweria.co/vlxyzo
 */

import { resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { log } from '#lib/logger.js';
import { TimeUtil } from '#lib/times.js';

const env = (key, fallback = '') => process.env[key]?.trim() || fallback;
const sourceDir = resolve(import.meta.dirname, '..', 'source');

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

// -- begin configuration --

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

export const message = {
	loading: '⏳ <i>Hold up, cooking something up for ya...</i>',
	done: '✅ <b>All set, we good!</b>',
	error: '❌ <b>Something glitched out</b>. Try again in a bit.',
	maintenance: "🛠️ <b>I'm getting a quick tune up</b>. Hit me up again in a bit!",
	selfMode: '🔒 <b>Private mode is on</b>. Only vibing with my owner right now.',
	private: "💌 <b>Slide into my DMs for this one</b>, can't do it out here in public.",
	group: '👥 <b>Group only</b>. Drop this command inside a group chat.',
	groupBanned:
		'🚫 <b>This group is blacklisted from using {bot}</b>.\n\n📝 <b>Reason:</b> {reason}\n🗓️ <b>Since:</b> {since}',
	groupNotRegistered:
		'📋 <b>This group is not registered yet</b>. Register it first with <code>{register}</code>.',
	groupMuted: '🔇 <b>Admins put me on mute in this group right now</b>.',
	adminOnly: "🛡️ <b>Admins only</b>. You don't have the perms for this.",
	botAdmin: '🤖 <b>Make me an admin first in this group so I can pull this off</b>.',
	owner: "❗ <b>Nice try, but you're not my owner. Hands off!</b>",
	banned: "🚫 <b>Oof, you're blacklisted from using {bot}</b>.\n\n📝 <b>Reason:</b> {reason}\n🗓️ <b>Since:</b> {since}",
	premium: '💎 <b>Premium only</b>. Type <code>{premium}</code> to unlock this perk!',
	groupPremium:
		'💎 <b>Premium group only</b>. Upgrade this group by typing <code>{premium}</code> to use this!',
	limit: "📉 <b>You're out of daily limit</b>. Wait for tomorrow's reset or go premium!",
	groupLimit:
		"📉 <b>This group's daily limit is dry</b>. Wait for tomorrow's reset or go premium!",
	limitNotEnough:
		'⚠️ <b>Not enough {target} limit</b>. Need <code>{cost}</code>, only <code>{remaining}</code> left.',
	notRegistered: '🔑 Hold on, who dis? Register first by typing <code>{register}</code>.',
	notJoined: '📢 <b>Join my channel first</b> to unlock this command: {channel}',
	ownerAway:
		"🌙 <b>My owner is AFK right now</b>. Drop a message and he'll hit you back later.\n\n📝 <b>Reason:</b> {reason}\n🗓️ <b>Since:</b> {since}",
	userAfk:
		'💤 <b>{user} is AFK right now</b>.\n\n📝 <b>Reason:</b> {reason}\n🗓️ <b>Since:</b> {since}',
	disabled: '⛔ <b>This command is turned off right now</b>. Try something else.',
	dbUnavailable: '🗄️ <b>Database is acting up right now</b>. Try again in a bit.',
	replyRequired: '↩️ <b>Reply to a message first</b> so I know what to work with.',
	mediaRequired: '📎 <b>Attach or reply to media</b> to run this command.',
	didyoumean:
		'❓ <b>Huh? Typo alert. Did you mean this one?</b>\n\n💬 <b>Command:</b> {command}\n📊 <b>Similarity:</b> {similarity}',
	missingArgs:
		'⚠️ <b>You forgot the args!</b> Do it like this:\n📝 <b>Example:</b> <code>{format}</code>',
	cooldown:
		"⏱️ Chill, you're moving too fast! Wait <code>{time}</code> before running that again.",
	start: "👋 Yo {user}! <b>{greetings}</b>.\n\nIt's <b>{bot}</b> in the house! Down to help you out with whatever you need.\n\n<blockquote>💡 Type <code>{menu}</code> whenever you're ready to roll!</blockquote>",
};

// -- end of configuration --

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
	message,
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
