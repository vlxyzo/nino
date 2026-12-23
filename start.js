/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { log } from '#lib/logger.js';
import { sys } from './script/sys.js';

const max_crashes = 5;
const crash_win_ms = 60_000;
const rstrt_delay_ms = 3_000;
const gc_interval_ms = 15 * 60 * 1000;
const fkill_ms = 8_000;
const ily_harisa = join(import.meta.dirname, 'script', 'main.js'); // :)

let child = null;
let crashTimes = [];
let gcTimer;
let restartTimer;
let fkillTimer;
let isShutdown = false;
let isRestart = false;

function exit(code = 0) {
	clearInterval(gcTimer);
	clearTimeout(restartTimer);
	clearTimeout(fkillTimer);
	process.exit(code);
}

function restart() {
	if (isShutdown || isRestart) return;
	isRestart = true;
	clearInterval(gcTimer);
	clearTimeout(restartTimer);

	if (child) {
		log.loading('Stopping current process before restarting...');
		child.kill();
		clearTimeout(fkillTimer);
		fkillTimer = setTimeout(() => {
			log.error('Child process did not exit in time. Forcing restart...');
			child?.kill('SIGKILL');
		}, fkill_ms);
		return;
	}

	start();
}

function handleMessage(message) {
	switch (message) {
		case 'reset':
			log.loading('Restart requested. Reloading...');
			restart();
			break;
		case 'uptime':
			if (child?.connected) child.send(process.uptime());
			break;
		case 'exit':
			shutdown('SIGTERM', 'Exit requested by child process. Shutting down...');
			break;
	}
}

function handleCrash(code, signal) {
	log.error(`Crashed with exit code ${code ?? signal}`);

	const now = Date.now();
	crashTimes = crashTimes.filter(t => now - t <= crash_win_ms);
	crashTimes.push(now);

	if (crashTimes.length >= max_crashes) {
		log.error(`Crashed ${crashTimes.length} times within 1 minute. Stopping auto restart`);
		exit(1);
	}

	log.loading('Auto restarting in 3s...');
	clearTimeout(restartTimer);
	restartTimer = setTimeout(start, rstrt_delay_ms);
}

function start() {
	const args = ['--expose-gc', ily_harisa, ...process.argv.slice(2)];

	isRestart = false;
	clearTimeout(restartTimer);

	child = spawn(process.execPath, args, {
		stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
	});

	child.on('error', err => {
		log.error('Child process error:', err);
		if (!child?.pid) exit(1);
	});

	child.on('message', handleMessage);
	child.on('exit', (code, signal) => {
		clearTimeout(fkillTimer);
		child = null;

		if (isShutdown) {
			log.success('Process stopped manually. See you again soon! <3');
			exit(0);
		}

		if (isRestart) {
			log.loading('Previous process stopped. Starting a fresh instance...');
			start();
			return;
		}

		if (code !== 0) {
			handleCrash(code, signal);
			return;
		}

		log.success('Process exited cleanly. See you again soon! <3');
		exit(0);
	});

	clearInterval(gcTimer);
	gcTimer = setInterval(() => {
		if (child?.connected) child.send('gc');
	}, gc_interval_ms);
}

function shutdown(signal, logMessage = `${signal} triggered. Shutting down...`) {
	if (isShutdown) return;
	isShutdown = true;

	log.warning(logMessage);
	clearInterval(gcTimer);
	clearTimeout(restartTimer);

	if (!child) exit(0);

	child.kill(signal);
	clearTimeout(fkillTimer);
	fkillTimer = setTimeout(() => {
		log.error('Child process did not exit in time. Forcing shutdown...');
		child?.kill('SIGKILL');
		exit(1);
	}, fkill_ms);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

sys();
start();
