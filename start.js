/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     Velix & Chelsea
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { log } from '#lib/logger.js';
import { sys } from './script/sys.js';

class Manager {
	entryPath;
	maxCrashes = 5;
	crashWindowMs = 60_000;
	gcIntervalMs = 15 * 60 * 1000;
	child = null;
	crashCount = 0;
	lastCrash = Date.now();
	gcTimer;
	forceKillTimer;
	restartTimer;
	isShutdown = false;
	isRestart = false;

	constructor(entryPath) {
		this.entryPath = entryPath;
		this.bindSystemSignals();
	}

	start() {
		this.isRestart = false;
		this.clearRestartTimer();

		const args = ['--expose-gc', this.entryPath, ...process.argv.slice(2)];
		this.child = spawn(process.execPath, args, {
			stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
		});

		this.bindChildEvents();
		this.startGc();
	}

	restart() {
		this.isRestart = true;
		this.clearRestartTimer();

		if (this.child) {
			log.loading('Stopping current process before restarting...');
			this.child.kill();
		} else {
			this.start();
		}
	}

	exit(code = 0) {
		this.stopGc();
		this.clearRestartTimer();

		if (this.forceKillTimer) {
			clearTimeout(this.forceKillTimer);
			this.forceKillTimer = undefined;
		}

		process.exit(code);
	}

	handleIpcMessage(message) {
		switch (message) {
			case 'reset':
				log.loading('Restart requested. Reloading...');
				this.restart();
				break;
			case 'uptime':
				if (this.child?.connected) {
					this.child.send(process.uptime());
				}
				break;
			case 'exit':
				this.exit(0);
				break;
		}
	}

	async gracefulShutdown(signal) {
		if (this.isShutdown) return;
		this.isShutdown = true;

		log.warning(`${signal} triggered. Shutting down gracefully...`);
		this.stopGc();
		this.clearRestartTimer();

		if (!this.child) {
			this.exit(0);
			return;
		}

		this.child.kill(signal);

		this.forceKillTimer = setTimeout(() => {
			log.error('Child process did not exit in time. Forcing shutdown...');
			this.child?.kill('SIGKILL');
			this.exit(1);
		}, 8000);
	}

	bindChildEvents() {
		if (!this.child) return;
		this.child.on('message', data => this.handleIpcMessage(data));

		this.child.on('exit', (code, signal) => {
			this.child = null;

			if (this.isShutdown) {
				log.success('Process stopped manually. See you again soon! <3');
				this.exit(0);
			}

			if (this.isRestart) {
				log.loading('Previous process stopped. Starting a fresh instance...');
				this.start();
				return;
			}

			if (code !== 0) {
				this.handleCrash(code, signal);
			} else {
				log.success('Process exited cleanly. See you again soon! <3');
				this.exit(0);
			}
		});
	}

	handleCrash(code, signal) {
		log.error(`Crashed with exit code ${code ?? signal}`);
		const now = Date.now();

		if (now - this.lastCrash > this.crashWindowMs) {
			this.crashCount = 0;
		}

		this.crashCount++;
		this.lastCrash = now;

		if (this.crashCount >= this.maxCrashes) {
			log.error(`Crashed ${this.crashCount} times within 1 minute. Stopping auto restart`);
			this.exit(1);
			return;
		}

		log.loading('Auto restarting in 3s...');
		this.clearRestartTimer();
		this.restartTimer = setTimeout(() => {
			this.restartTimer = undefined;
			this.start();
		}, 3000);
	}

	startGc() {
		this.stopGc();

		this.gcTimer = setInterval(() => {
			if (this.child?.connected) {
				this.child.send('gc');
			}
		}, this.gcIntervalMs);
	}

	stopGc() {
		if (this.gcTimer) {
			clearInterval(this.gcTimer);
			this.gcTimer = undefined;
		}
	}

	clearRestartTimer() {
		if (this.restartTimer) {
			clearTimeout(this.restartTimer);
			this.restartTimer = undefined;
		}
	}

	bindSystemSignals() {
		const onSignal = signal => {
			this.gracefulShutdown(signal).catch(err => {
				log.error(`Shutdown error: ${String(err)}`);
				process.exit(1);
			});
		};

		process.once('SIGINT', () => onSignal('SIGINT'));
		process.once('SIGTERM', () => onSignal('SIGTERM'));
	}
}

const engine = join(import.meta.dirname, './script/main.js');
const nino = new Manager(engine);

sys();
nino.start();
