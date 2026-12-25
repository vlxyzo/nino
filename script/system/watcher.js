/**
 * Nino Project — v0.9.5-alpha
 * Author :: vlxyzo - shosuc3ll
 * License :: MIT
 * Repository :: https://github.com/vlxyzo/nino
 * Support :: https://saweria.co/vlxyzo
 */

import { log } from '#lib/logger.js';

const probe_timeout_ms = 10_000;
const fail_threshold = 2;
const base_backoff_ms = 3_000;
const max_backoff_ms = 60_000;
const max_retry_after_ms = 5 * 60_000;
const max_conflicts = 3;
const min_restart_gap_ms = 2 * 60_000;
const stop_timeout_ms = 5_000;
const token_re = /\/bot\d+:[A-Za-z0-9_-]+/g;
const net_msg_re = /timeout|socket hang up|econnreset|fetch failed|network/i;

const retryable_net_codes = new Set([
	'ECONNRESET',
	'ECONNREFUSED',
	'ETIMEDOUT',
	'ENOTFOUND',
	'EAI_AGAIN',
	'EPIPE',
	'EHOSTUNREACH',
	'ENETUNREACH',
	'UND_ERR_CONNECT_TIMEOUT',
	'UND_ERR_HEADERS_TIMEOUT',
	'UND_ERR_SOCKET',
]);

function formatError(err) {
	const code = err?.response?.error_code ?? err?.code ?? err?.cause?.code;
	const raw = String(err?.response?.description ?? err?.message ?? err ?? 'unknown error');
	const clean = raw.replace(token_re, '/bot[REDACTED]').slice(0, 200);
	return code ? `${code}: ${clean}` : clean;
}

function getErrorStatus(err) {
	return Number(err?.response?.error_code ?? 0);
}

function getRetryAfterMs(err) {
	const sec = Number(err?.response?.parameters?.retry_after ?? err?.parameters?.retry_after);
	if (!Number.isFinite(sec) || sec <= 0) return 0;
	return Math.min(Math.max(Math.round(sec * 1000), 1_000), max_retry_after_ms);
}

function isTransientError(err) {
	const status = getErrorStatus(err);
	if (status === 429 || status >= 500) return true;
	if (status >= 400) return false;

	const code = err?.code ?? err?.cause?.code;
	if (typeof code === 'string' && retryable_net_codes.has(code)) return true;

	if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.name === 'FetchError') {
		return true;
	}

	return net_msg_re.test(String(err?.message ?? ''));
}

function clearTimer(timer) {
	if (timer) clearTimeout(timer);
}

function withTimeout(fn, timeoutMs) {
	let timer;
	const timeoutPromise = new Promise((_, reject) => {
		timer = setTimeout(() => {
			const err = new Error(`Probe timed out after ${timeoutMs}ms`);
			err.code = 'ETIMEDOUT';
			reject(err);
		}, timeoutMs);
		timer.unref?.();
	});

	const taskPromise = Promise.resolve().then(fn);
	taskPromise.catch(() => {});

	return Promise.race([taskPromise, timeoutPromise]).finally(() => {
		clearTimeout(timer);
	});
}

async function waitSettled(promise, timeoutMs) {
	if (!promise) return true;
	let timer;
	const settled = await Promise.race([
		promise.then(
			() => true,
			() => true
		),
		new Promise(resolve => {
			timer = setTimeout(() => resolve(false), timeoutMs);
			timer.unref?.();
		}),
	]);
	clearTimeout(timer);
	return settled;
}

function backoffDelay(attempt) {
	const exp = Math.min(base_backoff_ms * 2 ** Math.min(attempt, 6), max_backoff_ms);
	const jitter = 0.8 + Math.random() * 0.4;
	return Math.round(exp * jitter);
}

export function createConnectionWatcher(tgBot, options = {}) {
	const isWebhook = options.mode === 'webhook';
	const probeIntervalMs = Math.max(
		15_000,
		Number(options.intervalMs) || (isWebhook ? 180_000 : 60_000)
	);
	const probeTimeoutMs = Math.max(2_000, Number(options.probeTimeoutMs) || probe_timeout_ms);
	const staleMs = Math.max(2 * 60_000, probeIntervalMs * 2);
	const onFatal = typeof options.onFatal === 'function' ? options.onFatal : null;

	let stopped = false;
	let started = false;
	let restarting = false;
	let probing = false;
	let degraded = false;
	let failCount = 0;
	let retryCount = 0;
	let conflictCount = 0;
	let lastAliveAt = 0;
	let lastProbeAt = 0;
	let lastRestartAt = 0;
	let lastWebhookError = '';
	let webhookMissingWarned = false;
	let launchPromise = null;
	let probeTimer = null;
	let reconnectTimer = null;
	let savedLaunchOpts = {};
	let savedOnLaunch = null;

	const markAlive = () => {
		lastAliveAt = Date.now();
	};

	const stop = () => {
		if (stopped) return;
		stopped = true;
		clearTimer(probeTimer);
		clearTimer(reconnectTimer);
		probeTimer = null;
		reconnectTimer = null;
	};

	const failFatal = (err, message) => {
		if (stopped) return;
		log.error(`${message}: ${formatError(err)}`);
		stop();
		onFatal?.(err);
	};

	const scheduleReconnect = delayMs => {
		if (stopped || isWebhook) return;
		clearTimer(reconnectTimer);
		reconnectTimer = setTimeout(
			() => {
				reconnectTimer = null;
				if (!stopped && !restarting && !launchPromise) launchPolling();
			},
			Math.max(1_000, delayMs)
		);
		reconnectTimer.unref?.();
	};

	const handleLaunchError = err => {
		const status = getErrorStatus(err);

		if (status === 401) {
			failFatal(err, 'Invalid Telegram bot token');
			return;
		}

		if (status === 409) {
			conflictCount++;
			if (conflictCount >= max_conflicts) {
				failFatal(err, 'Polling conflict persisted; another instance may be running');
				return;
			}
			degraded = true;
			const delay = Math.min(15_000 * conflictCount, max_backoff_ms);
			log.warning(
				`Polling conflict (${conflictCount}/${max_conflicts}), retrying in ${Math.round(delay / 1000)}s`
			);
			scheduleReconnect(delay);
			return;
		}

		if (!isTransientError(err)) {
			failFatal(err, 'Telegram polling failed permanently');
			return;
		}

		degraded = true;
		const delay = getRetryAfterMs(err) || backoffDelay(retryCount);
		retryCount++;
		log.warning(
			`Telegram polling error (${formatError(err)}), retrying in ${Math.round(delay / 1000)}s`
		);
		scheduleReconnect(delay);
	};

	const launchPolling = () => {
		if (stopped || launchPromise) return;

		let run;
		try {
			run = Promise.resolve(
				tgBot.launch(savedLaunchOpts, () => {
					retryCount = 0;
					conflictCount = 0;
					markAlive();
					if (degraded) {
						degraded = false;
						failCount = 0;
						log.success('Telegram connection restored');
					}
					savedOnLaunch?.();
				})
			);
		} catch (err) {
			handleLaunchError(err);
			return;
		}

		launchPromise = run;

		run.then(
			() => {
				if (launchPromise !== run) return;
				launchPromise = null;
				if (stopped || restarting) return;
				log.warning('Telegram polling stopped unexpectedly');
				scheduleReconnect(base_backoff_ms);
			},
			err => {
				if (launchPromise !== run) return;
				launchPromise = null;
				if (stopped || restarting) return;
				handleLaunchError(err);
			}
		);
	};

	const restartPolling = async reason => {
		if (stopped || restarting || isWebhook) return;
		const now = Date.now();
		if (now - lastRestartAt < min_restart_gap_ms) return;

		restarting = true;
		lastRestartAt = now;
		clearTimer(reconnectTimer);
		reconnectTimer = null;

		log.warning(`Restarting Telegram polling (${reason})`);
		const activePromise = launchPromise;
		try {
			tgBot.stop(reason);
		} catch {}

		const didStop = await waitSettled(activePromise, stop_timeout_ms);
		restarting = false;

		if (stopped) return;
		if (!didStop) {
			const err = new Error('Previous polling loop did not stop in time');
			err.code = 'POLLING_STUCK';
			failFatal(err, 'Telegram polling recovery failed');
			return;
		}

		launchPolling();
	};

	const probePolling = async () => {
		if (!degraded && Date.now() - lastAliveAt < probeIntervalMs) return false;

		await withTimeout(() => tgBot.telegram.getMe(), probeTimeoutMs);
		if (stopped) return false;
		lastProbeAt = Date.now();

		const wasDegraded = degraded;
		failCount = 0;
		degraded = false;

		if (!wasDegraded) return false;

		log.success('Telegram connection restored');
		if (!launchPromise && !restarting) {
			clearTimer(reconnectTimer);
			reconnectTimer = null;
			launchPolling();
			return false;
		}

		return Date.now() - lastAliveAt >= staleMs;
	};

	const probeWebhook = async () => {
		const info = await withTimeout(() => tgBot.telegram.getWebhookInfo(), probeTimeoutMs);
		if (stopped) return;
		lastProbeAt = Date.now();

		if (degraded) {
			degraded = false;
			failCount = 0;
			log.success('Telegram connection restored');
		} else {
			failCount = 0;
		}

		if (!info?.url) {
			if (!webhookMissingWarned) {
				webhookMissingWarned = true;
				log.warning('Telegram webhook URL is empty');
			}
		} else {
			webhookMissingWarned = false;
		}

		const errMsg = info?.last_error_message
			? `${info.last_error_date ?? 0}:${info.last_error_message.replace(token_re, '/bot[REDACTED]').slice(0, 160)}`
			: '';
		if (errMsg && errMsg !== lastWebhookError) {
			lastWebhookError = errMsg;
			log.warning(
				`Telegram webhook error (pending=${info.pending_update_count ?? 0}): ${errMsg}`
			);
		} else if (!errMsg) {
			lastWebhookError = '';
		}
	};

	const runProbe = async () => {
		if (stopped || probing || restarting) return;
		probing = true;
		let needRestart = false;

		try {
			if (isWebhook) await probeWebhook();
			else needRestart = await probePolling();
		} catch (err) {
			if (stopped) return;
			if (getErrorStatus(err) === 401) {
				failFatal(err, 'Invalid Telegram bot token');
				return;
			}

			failCount++;
			if (failCount < fail_threshold) {
				log.debug(`Telegram probe failed (${failCount}): ${formatError(err)}`);
			} else if (!degraded) {
				degraded = true;
				log.warning(`Telegram connection degraded: ${formatError(err)}`);
			}
		} finally {
			probing = false;
		}

		if (needRestart) await restartPolling('stale-after-outage');
	};

	const scheduleProbe = () => {
		if (stopped) return;
		clearTimer(probeTimer);
		probeTimer = setTimeout(() => {
			probeTimer = null;
			runProbe().finally(scheduleProbe);
		}, probeIntervalMs);
		probeTimer.unref?.();
	};

	const start = async (launchOpts = {}, onLaunch) => {
		if (stopped || started) return;
		started = true;
		savedLaunchOpts = launchOpts;
		savedOnLaunch = onLaunch;
		markAlive();

		if (isWebhook) {
			await tgBot.launch(launchOpts, () => {
				markAlive();
				onLaunch?.();
			});
			scheduleProbe();
			return;
		}

		launchPolling();
		scheduleProbe();
	};

	const getStatus = () => ({
		mode: isWebhook ? 'webhook' : 'polling',
		running: !stopped && (isWebhook || Boolean(launchPromise)),
		degraded,
		failCount,
		retryCount,
		lastAliveAt: lastAliveAt ? new Date(lastAliveAt).toISOString() : null,
		lastProbeAt: lastProbeAt ? new Date(lastProbeAt).toISOString() : null,
	});

	return { start, markAlive, stop, getStatus };
}
