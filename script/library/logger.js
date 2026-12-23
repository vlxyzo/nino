/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { inspect, styleText } from 'node:util';
import { TimeUtil } from './times.js';

const levels = Object.freeze({
	silent: 0,
	error: 1,
	warn: 2,
	info: 3,
	debug: 4,
	trace: 5,
});
const rawLevel = String(process.env.LOG_LEVEL ?? 'info')
	.trim()
	.toLowerCase();
const minLevel = levels[rawLevel] ?? levels.info;
const timestamp = () => styleText(['gray'], TimeUtil.formatTime('HH:mm:ss'));
const formatArgs = (...args) =>
	args
		.map(value => {
			if (value instanceof Error) return value.stack || value.message;
			if (Buffer.isBuffer(value)) return `<Buffer ${value.length} bytes>`;
			if (typeof value === 'object' && value !== null) {
				return inspect(value, {
					depth: 3,
					maxArrayLength: 20,
					maxStringLength: 500,
					compact: true,
				});
			}
			return String(value ?? '');
		})
		.join(' ');

export const log = {
	error: (...args) => {
		if (minLevel < levels.error) return;
		console.error(
			`${timestamp()} ${styleText(['white', 'bgRed', 'bold'], '[X]')} ${styleText(['red'], formatArgs(...args))}`
		);
	},
	warning: (...args) => {
		if (minLevel < levels.warn) return;
		console.warn(
			`${timestamp()} ${styleText(['yellow', 'bold'], '[!]')} ${formatArgs(...args)}`
		);
	},
	success: (...args) => {
		if (minLevel < levels.info) return;
		console.log(`${timestamp()} ${styleText(['green', 'bold'], '[✓]')} ${formatArgs(...args)}`);
	},
	debug: (...args) => {
		if (minLevel < levels.debug) return;
		console.log(`${timestamp()} ${styleText(['gray', 'bold'], '[=]')} ${formatArgs(...args)}`);
	},
	trace: (...args) => {
		if (minLevel < levels.trace) return;
		console.log(`${timestamp()} ${styleText(['gray', 'dim'], '[~]')} ${formatArgs(...args)}`);
	},
	loading: (...args) => {
		if (minLevel < levels.info) return;
		console.log(styleText(['gray', 'italic'], formatArgs(...args)));
	},
	info: (...args) => {
		if (minLevel < levels.info) return;
		console.info(`${timestamp()} ${styleText(['blue', 'bold'], '[•]')} ${formatArgs(...args)}`);
	},
	nino: (me, ...message) => {
		if (minLevel < levels.info) return;
		console.log(
			`${timestamp()} ${styleText(['bgMagenta', 'white', 'bold'], `[+] ${formatArgs(me)}`)} ${formatArgs(...message)}`
		);
	},
	user: (sender, ...command) => {
		if (minLevel < levels.info) return;
		console.log(
			`${timestamp()} ${styleText(['white', 'bold'], `[>] ${formatArgs(sender)}`)} executed ${formatArgs(...command)}`
		);
	},
};
