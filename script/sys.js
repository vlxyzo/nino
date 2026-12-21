/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     Velix & Chelsea
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { spawnSync } from 'node:child_process';

export function sys() {
	const nodeU = Number(process.versions.node.split('.')[0]);
	const npmC = spawnSync('npm', ['-v'], {
		encoding: 'utf8',
		shell: process.platform === 'win32',
	});

	const npmU = Number((npmC.stdout || '0').trim().split('.')[0]);
	const ffmpegC = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' });

	if (nodeU < 24) {
		log.error(
			`This project needs Node.js v24+ [yours v${process.versions.node}]. Please run: npm run setup`
		);
		process.exit(1);
	}

	if (npmC.status !== 0 || npmU < 11) {
		log.error(
			`This project needs npm v11+ [yours v${(npmC.stdout || 'none').trim()}]. Please run: npm run setup`
		);
		process.exit(1);
	}

	if (ffmpegC.status !== 0) {
		log.error(
			`This project needs FFmpeg, but its not installed globally. Please run: npm run setup`
		);
		process.exit(1);
	}
}
