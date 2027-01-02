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

export function cEngine() {
	const nodeMajor = Number(process.versions.node.split('.')[0]);
	const npmCheck =
		process.platform === 'win32'
			? spawnSync('npm -v', { encoding: 'utf8', timeout: 10_000, shell: true })
			: checkBin('npm', ['-v']);

	const npmVersion = (npmCheck.stdout || '').trim();
	const npmMajor = Number(npmVersion.split('.')[0] || 0);
	const ffmpegCheck = checkBin('ffmpeg', ['-version'], { stdio: 'ignore' });
	const ffprobeCheck = checkBin('ffprobe', ['-version'], { stdio: 'ignore' });
	const token = process.env.BOT_TOKEN?.trim();
	const conn = process.env.BOT_CONN?.trim();
	const webhookUrl = process.env.WEBHOOK_URL?.trim().replace(/\/+$/, '') || '';
	const hasDbUrl = Boolean(process.env.DB_URL?.trim());
	const hasDbKey = Boolean(process.env.DB_KEY?.trim());
	const dbDir = resolve(import.meta.dirname, '..', 'database');

	mkdirSync(dbDir, { recursive: true });

	if (nodeMajor < 24) {
		log.error(
			`Nino needs Node.js v24+ (yours v${process.versions.node}). Please run: npm run setup`
		);
		process.exit(1);
	}

	if (npmCheck.error || npmCheck.status !== 0 || npmMajor < 11) {
		log.error(
			`Nino needs npm v11+ (yours v${npmVersion || 'none'}). Please run: npm run setup`
		);
		process.exit(1);
	}

	if (ffmpegCheck.error || ffmpegCheck.status !== 0) {
		log.error('Nino needs FFmpeg, but its not installed globally. Please run: npm run setup');
		process.exit(1);
	}

	if (ffprobeCheck.error || ffprobeCheck.status !== 0) {
		log.warning(
			'ffprobe not found globally. Media probing via ffmpeg.probe() will be unavailable'
		);
	}

	if (!token) {
		log.error('BOT_TOKEN is missing! Fill in your .env file first');
		process.exit(1);
	}

	if (conn === 'webhook' && (!webhookUrl || /^https?:$/.test(webhookUrl))) {
		log.error('BOT_CONN is webhook but url is missing. Please set it in your .env file');
		process.exit(1);
	}

	if (hasDbUrl !== hasDbKey) {
		log.warning('Incomplete Supabase config. Both DB_URL and DB_KEY should be set together');
	}
}
