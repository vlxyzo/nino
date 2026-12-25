/**
 * Nino Project — v0.9.5-alpha
 * Author :: vlxyzo - shosuc3ll
 * License :: MIT
 * Repository :: https://github.com/vlxyzo/nino
 * Support :: https://saweria.co/vlxyzo
 */

import { Telegraf } from 'telegraf';
import { bot as botCfg } from './config.js';
import { shutdownAI } from '#lib/agent.js';
import { ffmpeg } from '#lib/ffmpeg.js';
import { log } from '#lib/logger.js';
import { closeTgAgent } from '#lib/utils.js';
import { GlobCache } from '#system/cache.js';
import { closeDatabase, initDatabase } from '#system/database.js';
import { registerHandler } from '#system/handler.js';
import { loadPlugins, watchPlugins } from '#system/loader.js';
import { createConnectionWatcher } from '#system/watcher.js';

const shutdown_timeout_ms = 7_000;
const conn_modes = new Set(['polling', 'webhook']);

let tgBot = null;
let connWatcher = null;
let pluginWatcher = null;
let launched = false;
let dbReady = false;
let shuttingDown = false;

const formatError = err => {
	const raw = err instanceof Error ? err.stack || err.message : String(err ?? 'Unknown error');
	return botCfg.token ? raw.replaceAll(botCfg.token, '[REDACTED]') : raw;
};

const stopBot = signal => {
	if (!tgBot) return true;
	try {
		tgBot.stop(signal);
		return true;
	} catch (err) {
		if (/not running/i.test(err?.message ?? '')) return true;
		log.warning('Failed to stop Telegraf cleanly:', formatError(err));
		return false;
	}
};

const shutdown = async (signal, exitCode = 0, cause = null) => {
	if (shuttingDown) return;
	shuttingDown = true;

	if (cause) log.error(`Fatal [${signal}]:`, formatError(cause));
	else log.info(`Shutting down (${signal})...`);

	const forceTimer = setTimeout(() => {
		log.error(`Shutdown timed out after ${shutdown_timeout_ms}ms, forcing exit`);
		process.exit(1);
	}, shutdown_timeout_ms);
	forceTimer.unref();

	let finalCode = exitCode;

	pluginWatcher?.stop();
	connWatcher?.stop();

	if (launched && !stopBot(signal)) finalCode = 1;

	shutdownAI();
	ffmpeg.killAll();
	closeTgAgent();

	if (dbReady) {
		try {
			await closeDatabase();
		} catch (err) {
			finalCode = 1;
			log.error('Failed to close database:', formatError(err));
		}
	}

	GlobCache.destroyAll();
	clearTimeout(forceTimer);
	process.exit(finalCode);
};

process.on('SIGINT', () => void shutdown('SIGINT', 0));
process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('message', msg => {
	if (msg === 'gc') global.gc?.();
});

process.on('unhandledRejection', err => {
	log.error('Unhandled rejection:', formatError(err));
});

process.on('uncaughtException', err => {
	void shutdown('UNCAUGHT_EXCEPTION', 1, err);
});

const main = async () => {
	if (!botCfg.token) throw new Error('BOT_TOKEN is missing');

	const connMode = String(botCfg.connection ?? 'polling')
		.trim()
		.toLowerCase();
	if (!conn_modes.has(connMode)) {
		throw new Error(`Invalid BOT_CONN ${connMode}, expected polling or webhook`);
	}

	let launchOptions = {};
	if (connMode === 'webhook') {
		if (!botCfg.webhookUrl) throw new Error('WEBHOOK_URL is required when BOT_CONN=webhook');

		const port = Number(botCfg.port);
		if (!Number.isInteger(port) || port < 1 || port > 65_535) {
			throw new Error('PORT must be an integer between 1 and 65535 for webhook mode');
		}
		launchOptions = { webhook: { domain: botCfg.webhookUrl, port } };
	}

	log.loading(`Starting ${botCfg.name} v${botCfg.version}...`);

	const removedTmp = await ffmpeg.cleanupTemp();
	if (removedTmp > 0) log.info(`Cleaned ${removedTmp} stale temp file(s)`);

	await initDatabase();
	dbReady = true;

	if (shuttingDown) return;

	await loadPlugins();
	if (shuttingDown) return;

	tgBot = new Telegraf(botCfg.token);
	tgBot.catch((err, ctx) => {
		const updateId = ctx?.update?.update_id ?? 'unknown';
		const updateType = ctx?.updateType ?? 'unknown';
		log.error(`Update error [id=${updateId} type=${updateType}]:`, formatError(err));
	});

	tgBot.use((_ctx, next) => {
		connWatcher?.markAlive();
		return next();
	});

	registerHandler(tgBot);

	pluginWatcher = watchPlugins();
	connWatcher = createConnectionWatcher(tgBot, {
		mode: connMode,
		onFatal: err => {
			void shutdown('WATCHER_FATAL', 1, err);
		},
	});

	await connWatcher.start(launchOptions, () => {
		if (shuttingDown) {
			stopBot('SHUTDOWN');
			return;
		}
		const firstLaunch = !launched;
		launched = true;
		if (firstLaunch) {
			log.success(
				`${botCfg.name} v${botCfg.version} running as @${tgBot.botInfo?.username ?? 'unknown'} via ${connMode}`
			);
		}
	});
};

main().catch(err => {
	void shutdown('BOOT_ERROR', 1, err);
});
