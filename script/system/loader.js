/**
 * Nino Project — v0.9.5-alpha
 * Author :: vlxyzo - shosuc3ll
 * License :: MIT
 * Repository :: https://github.com/vlxyzo/nino
 * Support :: https://saweria.co/vlxyzo
 */

import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { log } from '#lib/logger.js';

const default_plugin_dir = resolve(import.meta.dirname, '..', 'plugin');

export const plugins = new Map();
export const commands = new Map();
export const callbacks = new Map();
const regexPlugins = [];

const toList = value => (Array.isArray(value) ? value : value != null ? [value] : []);
const normalizeRel = (baseDir, fullPath) => relative(baseDir, fullPath).replaceAll('\\', '/');

function stripStatefulFlags(regex) {
	return new RegExp(regex.source, regex.flags.replace(/[gy]/g, ''));
}

async function collectJsFiles(dir) {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (err) {
		if (err?.code === 'ENOENT') {
			log.warning(`Plugin directory not found: ${dir}`);
			return [];
		}
		throw err;
	}

	const files = [];
	for (const entry of entries) {
		if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await collectJsFiles(fullPath)));
		} else if (entry.isFile() && extname(entry.name) === '.js') {
			files.push(fullPath);
		}
	}
	return files.sort();
}

function isValidPlugin(mod) {
	if (!mod || typeof mod !== 'object') return false;
	const hasCmd =
		typeof mod.command === 'string' ||
		mod.command instanceof RegExp ||
		(Array.isArray(mod.command) && mod.command.length > 0);
	const hasRun = typeof mod.run === 'function';
	const hasCb = Boolean(mod.callbackPrefix) && typeof mod.onCallback === 'function';
	return (hasCmd && hasRun) || hasCb;
}

function unregisterPlugin(key) {
	const existing = plugins.get(key);
	if (!existing) return;

	for (const [cmd, target] of commands.entries()) {
		if (target === existing) commands.delete(cmd);
	}
	for (const [prefix, target] of callbacks.entries()) {
		if (target === existing) callbacks.delete(prefix);
	}
	for (let i = regexPlugins.length - 1; i >= 0; i--) {
		if (regexPlugins[i].plugin === existing) regexPlugins.splice(i, 1);
	}
	plugins.delete(key);
}

function registerPlugin(key, raw, baseDir, fullPath) {
	const relDir = normalizeRel(baseDir, resolve(fullPath, '..'));
	const category = relDir && relDir !== '.' ? relDir.split('/')[0] : 'general';
	const name = raw.name || basename(fullPath, '.js');
	const plugin = { ...raw, name, category, _key: key, _path: fullPath };

	plugins.set(key, plugin);

	for (const entry of [...toList(plugin.command), ...toList(plugin.alias)]) {
		if (entry instanceof RegExp) {
			regexPlugins.push({ regex: stripStatefulFlags(entry), plugin });
			continue;
		}
		if (typeof entry !== 'string') continue;
		const cmdKey = entry.toLowerCase().trim();
		if (!cmdKey) continue;
		if (commands.has(cmdKey)) {
			log.warning(
				`Duplicate command "${cmdKey}" in ${key} (kept ${commands.get(cmdKey)._key})`
			);
			continue;
		}
		commands.set(cmdKey, plugin);
	}

	if (typeof plugin.onCallback === 'function') {
		for (const prefix of toList(plugin.callbackPrefix)) {
			if (typeof prefix !== 'string' || !prefix.trim()) continue;
			const cbKey = prefix.trim();
			if (callbacks.has(cbKey)) {
				log.warning(
					`Duplicate callback prefix "${cbKey}" in ${key} (kept ${callbacks.get(cbKey)._key})`
				);
				continue;
			}
			callbacks.set(cbKey, plugin);
		}
	}

	return plugin;
}

async function importFresh(fullPath, bustCache) {
	const url = pathToFileURL(fullPath);
	if (bustCache)
		url.searchParams.set('v', `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
	return import(url.href);
}

export async function loadPlugins(dir = default_plugin_dir, { bustCache = false } = {}) {
	plugins.clear();
	commands.clear();
	callbacks.clear();
	regexPlugins.length = 0;

	const files = await collectJsFiles(dir);
	let loaded = 0;
	let failed = 0;

	for (const fullPath of files) {
		const key = normalizeRel(dir, fullPath);
		try {
			const mod = await importFresh(fullPath, bustCache);
			const raw = mod.default;
			if (!isValidPlugin(raw)) {
				log.warning(`Skipped invalid plugin: ${key}`);
				failed++;
				continue;
			}
			registerPlugin(key, raw, dir, fullPath);
			loaded++;
		} catch (err) {
			failed++;
			log.error(`Failed loading plugin ${key}:`, err?.message ?? err);
		}
	}

	log.success(`Loaded ${loaded} plugins (${commands.size} commands, ${failed} skipped/failed)`);
	return getLoaderStats();
}

export async function reloadPlugin(target, dir = default_plugin_dir) {
	const clean = String(target ?? '')
		.replaceAll('\\', '/')
		.trim();
	const current = plugins.get(clean);
	const fullPath = current?._path ?? resolve(dir, clean.endsWith('.js') ? clean : `${clean}.js`);
	const key = normalizeRel(dir, fullPath);

	const mod = await importFresh(fullPath, true);
	if (!isValidPlugin(mod.default)) {
		throw new Error(`Invalid plugin export: ${key}`);
	}

	unregisterPlugin(key);
	const plugin = registerPlugin(key, mod.default, dir, fullPath);
	log.info(`Reloaded plugin: ${key}`);
	return plugin;
}

export function unloadPlugin(target, dir = default_plugin_dir) {
	const clean = String(target ?? '')
		.replaceAll('\\', '/')
		.trim();
	const key = plugins.has(clean)
		? clean
		: normalizeRel(dir, resolve(dir, clean.endsWith('.js') ? clean : `${clean}.js`));
	if (!plugins.has(key)) return false;

	unregisterPlugin(key);
	log.info(`Unloaded plugin: ${key}`);
	return true;
}

const watch_debounce_ms = 300;

async function hashFile(fullPath) {
	const data = await readFile(fullPath);
	return createHash('sha256').update(data).digest('hex');
}

function isIgnoredPluginRel(rel) {
	if (!rel || rel.startsWith('..') || isAbsolute(rel)) return true;
	return rel.split('/').some(seg => seg.startsWith('.') || seg.startsWith('_'));
}

export function watchPlugins(dir = default_plugin_dir, { debounceMs = watch_debounce_ms } = {}) {
	const hashes = new Map();
	const pending = new Map();
	let closed = false;
	let chain = Promise.resolve();
	let watcher = null;

	const seedHashes = async () => {
		for (const plugin of plugins.values()) {
			if (closed) return;
			try {
				hashes.set(plugin._key, await hashFile(plugin._path));
			} catch {}
		}
	};

	const syncFile = async rel => {
		if (closed) return;
		const fullPath = resolve(dir, rel);
		const key = normalizeRel(dir, fullPath);
		if (isIgnoredPluginRel(key)) return;

		let info;
		try {
			info = await stat(fullPath);
		} catch (err) {
			if (err?.code !== 'ENOENT') {
				log.warning(`Plugin watch stat failed for ${key}: ${err?.message ?? err}`);
				return;
			}

			if (extname(key) === '.js') {
				hashes.delete(key);
				unloadPlugin(key, dir);
				return;
			}

			const prefix = `${key}/`;
			for (const loadedKey of [...plugins.keys()]) {
				if (loadedKey.startsWith(prefix)) {
					hashes.delete(loadedKey);
					unloadPlugin(loadedKey, dir);
				}
			}
			return;
		}

		if (!info.isFile() || extname(key) !== '.js') return;

		let nextHash;
		try {
			nextHash = await hashFile(fullPath);
		} catch (err) {
			if (err?.code === 'ENOENT') {
				hashes.delete(key);
				unloadPlugin(key, dir);
			} else {
				log.warning(`Plugin watch read failed for ${key}: ${err?.message ?? err}`);
			}
			return;
		}

		if (hashes.get(key) === nextHash) return;

		try {
			await reloadPlugin(key, dir);
			hashes.set(key, nextHash);
		} catch (err) {
			log.error(`Hot reload failed for ${key}:`, err?.message ?? err);
		}
	};

	const schedule = rawName => {
		if (closed || !rawName) return;
		const rel = String(rawName).replaceAll('\\', '/');
		if (isIgnoredPluginRel(rel)) return;
		if (extname(rel) && extname(rel) !== '.js') return;

		const prev = pending.get(rel);
		if (prev) clearTimeout(prev);

		const timer = setTimeout(
			() => {
				pending.delete(rel);
				chain = chain.then(() => syncFile(rel));
			},
			Math.max(50, debounceMs)
		);
		timer.unref?.();
		pending.set(rel, timer);
	};

	try {
		watcher = watch(dir, { recursive: true }, (_event, filename) => {
			schedule(filename);
		});
		watcher.unref?.();
	} catch (err) {
		log.warning(`Plugin watcher unavailable (${err?.code ?? err?.message}); HMR disabled`);
		return { stop: () => {} };
	}

	const stop = () => {
		if (closed) return;
		closed = true;
		for (const timer of pending.values()) clearTimeout(timer);
		pending.clear();
		hashes.clear();
		watcher.close();
	};

	watcher.on('error', err => {
		log.warning(`Plugin watcher error (${err?.code ?? err?.message}); stopping watcher`);
		stop();
	});

	chain = chain.then(seedHashes);
	log.info(`Watching plugins in ${dir}`);
	return { stop };
}

export function findCommand(input) {
	const cmd = String(input ?? '')
		.toLowerCase()
		.trim();
	if (!cmd) return null;
	const exact = commands.get(cmd);
	if (exact) return exact;

	for (const entry of regexPlugins) {
		if (entry.regex.test(cmd)) return entry.plugin;
	}
	return null;
}

export function findCallback(data) {
	if (typeof data !== 'string' || !data) return null;
	let bestPrefix = '';
	let bestPlugin = null;

	for (const [prefix, plugin] of callbacks.entries()) {
		if (data.startsWith(prefix) && prefix.length > bestPrefix.length) {
			bestPrefix = prefix;
			bestPlugin = plugin;
		}
	}
	return bestPlugin;
}

export function getByCategory() {
	const grouped = new Map();
	for (const plugin of plugins.values()) {
		if (!grouped.has(plugin.category)) grouped.set(plugin.category, []);
		grouped.get(plugin.category).push(plugin);
	}
	return grouped;
}

export function getLoaderStats() {
	return {
		plugins: plugins.size,
		commands: commands.size,
		regexCommands: regexPlugins.length,
		callbacks: callbacks.size,
	};
}
