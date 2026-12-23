/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { log } from '#lib/logger.js';

const checkBin = (cmd, args, opts = {}) =>
	spawnSync(cmd, args, {
		encoding: 'utf8',
		timeout: 10_000,
		...opts,
	});

export function sys() {
	const nodeMajor = Number(process.versions.node.split('.')[0]);
	if (nodeMajor < 24) {
		log.error(
			`This project needs Node.js v24+ [yours v${process.versions.node}]. Please run: npm run setup`
		);
		process.exit(1);
	}

	const npmCheck =
		process.platform === 'win32'
			? spawnSync('npm -v', { encoding: 'utf8', timeout: 10_000, shell: true })
			: checkBin('npm', ['-v']);

	const npmVersion = (npmCheck.stdout || '').trim();
	const npmMajor = Number(npmVersion.split('.')[0] || 0);
	if (npmCheck.error || npmCheck.status !== 0 || npmMajor < 11) {
		log.error(
			`This project needs npm v11+ [yours v${npmVersion || 'none'}]. Please run: npm run setup`
		);
		process.exit(1);
	}

	const ffmpegCheck = checkBin('ffmpeg', ['-version'], { stdio: 'ignore' });
	if (ffmpegCheck.error || ffmpegCheck.status !== 0) {
		log.error(
			'This project needs FFmpeg, but it is not installed globally. Please run: npm run setup'
		);
		process.exit(1);
	}

	const ffprobeCheck = checkBin('ffprobe', ['-version'], { stdio: 'ignore' });
	if (ffprobeCheck.error || ffprobeCheck.status !== 0) {
		log.warning(
			'ffprobe not found globally. Media probing via ffmpeg.probe() will be unavailable'
		);
	}

	const token = process.env.BOT_TOKEN?.trim();
	if (!token) {
		log.error('BOT_TOKEN is missing! Fill in your .env file (or environment variables) first');
		process.exit(1);
	}

	const conn = (process.env.BOT_CONN?.trim() || 'polling').toLowerCase();
	const webhookUrl = process.env.WEBHOOK_URL?.trim().replace(/\/+$/, '') || '';
	if (conn === 'webhook' && (!webhookUrl || /^https?:$/.test(webhookUrl))) {
		log.error(
			'BOT_CONN is "webhook" but WEBHOOK_URL is missing! Please set it in your .env file'
		);
		process.exit(1);
	}

	const hasDbUrl = Boolean(process.env.DB_URL?.trim());
	const hasDbKey = Boolean(process.env.DB_KEY?.trim());

	if (hasDbUrl !== hasDbKey) {
		log.warning('Incomplete Supabase config: both DB_URL and DB_KEY should be set together');
	}

	const dbDir = resolve(import.meta.dirname, '..', 'database');
	mkdirSync(dbDir, { recursive: true });
}
