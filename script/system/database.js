/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { database, interval, limit } from '../config.js';
import { log } from '#lib/logger.js';
import { TimeUtil } from '#lib/times.js';

const schema_version = 1;
const db_dir = resolve(import.meta.dirname, '..', '..', 'database');
const db_file = join(db_dir, 'database.json');
const backup_dir = join(db_dir, 'backups');
const backup_interval_ms = 6 * 60 * 60_000;
const max_backups = 14;
const stale_temp_ms = 5 * 60_000;
const cloud_page_size = 1000;
const cloud_batch_size = 200;
const req_timeout_ms = Math.min(15_000, Number(interval.maxTimeout) || 15_000);
const shutdown_sync_ms = 4_000;
const max_pg_int = 2_147_483_647;
const day_ms = 86_400_000;
const pg_id_re = /^-?\d{1,19}$/;
const pg_bigint_min = -(2n ** 63n);
const pg_bigint_max = 2n ** 63n - 1n;
const temp_file_re = /^\.(?:database|nino_db_).+\.tmp$/i;
const backup_file_re =
	/^nino_db_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[a-z0-9-]+(?:_[a-f0-9]{4})?\.json$/i;
const unsafe_keys = new Set(['__proto__', 'constructor', 'prototype']);
const reset_state_key = 'last_limit_reset';
const data_err_re = /^(?:22|23|42)[0-9A-Z]{3}$|^PGRST[12]\d{2}$/;
const user_cols =
	'id,telegram_id,username,first_name,last_name,is_registered,channel_joined,channel_checked_at,is_banned,user_limit,is_premium,premium_expires_at,is_afk,afk_reason,afk_since,date_registered,last_active';
const group_cols =
	'chat_id,title,is_registered,registered_by,date_registered,group_limit,is_premium,premium_expires_at,is_banned,last_active,group_setting';
const banned_user_cols = 'telegram_id,reason,banned_by,banned_at,expires_at';
const banned_group_cols = 'chat_id,reason,banned_by,banned_at,expires_at';
const bot_state_cols = 'key,value,updated_at';

const table_meta = Object.freeze({
	users: Object.freeze({ table: 'users', pk: 'telegram_id', cols: user_cols, order: 'id' }),
	groups: Object.freeze({ table: 'groups', pk: 'chat_id', cols: group_cols, order: 'chat_id' }),

	bannedUsers: Object.freeze({
		table: 'banned_users',
		pk: 'telegram_id',
		cols: banned_user_cols,
		order: 'telegram_id',
		parent: 'users',
	}),

	bannedGroups: Object.freeze({
		table: 'banned_groups',
		pk: 'chat_id',
		cols: banned_group_cols,
		order: 'chat_id',
		parent: 'groups',
	}),

	botState: Object.freeze({
		table: 'bot_state',
		pk: 'key',
		cols: bot_state_cols,
		order: 'key',
	}),
});

const store_keys = Object.freeze(['users', 'groups', 'bannedUsers', 'bannedGroups', 'botState']);

const stores = {
	users: new Map(),
	groups: new Map(),
	bannedUsers: new Map(),
	bannedGroups: new Map(),
	botState: new Map(),
};

const dirty = {
	users: new Map(),
	groups: new Map(),
	bannedUsers: new Map(),
	bannedGroups: new Map(),
	botState: new Map(),
};

const pendingFetches = {
	users: new Map(),
	groups: new Map(),
};

let supabase = null;
let initialized = false;
let initPromise = null;
let closing = false;
let changeSeq = 0;
let syncFailures = 0;
let syncPromise = null;
let diskTimer = null;
let syncTimer = null;
let maintenanceTimer = null;
let midnightTimer = null;
let diskWriteChain = Promise.resolve();
let backupPromise = null;
let lastBackupAt = 0;
let lastSyncAt = 0;
let lastSyncError = null;

const isPlainObject = value =>
	value !== null &&
	typeof value === 'object' &&
	!Array.isArray(value) &&
	(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function normalizeId(raw, { allowNegative = true } = {}) {
	if (raw === null || raw === undefined || raw === '') return null;
	let val;

	if (typeof raw === 'number') {
		if (!Number.isSafeInteger(raw)) return null;
		val = BigInt(raw);
	} else if (typeof raw === 'bigint') {
		val = raw;
	} else if (typeof raw === 'string') {
		const trimmed = raw.trim();

		if (!pg_id_re.test(trimmed)) return null;
		val = BigInt(trimmed);
	} else {
		return null;
	}

	if (val === 0n || val < pg_bigint_min || val > pg_bigint_max) return null;
	if (!allowNegative && val < 0n) return null;
	return val.toString();
}

function toPgId(idStr) {
	if (typeof idStr !== 'string') return idStr;
	const num = Number(idStr);
	return Number.isSafeInteger(num) && String(num) === idStr ? num : idStr;
}

function normalizeText(value, maxLen = 1000) {
	if (value === null || value === undefined) return null;
	const str = String(value).trim();
	return str ? str.slice(0, maxLen) : null;
}

function normalizeInt(value, fallback = 0) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.max(0, Math.min(max_pg_int, Math.trunc(num)));
}

function normalizeIso(value, fallback = null) {
	if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
		return fallback;
	}

	const parsed = value instanceof Date ? value : new Date(value);
	return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
}

function parseRequiredExpiry(expiresAt) {
	if (expiresAt === null || expiresAt === undefined || expiresAt === '') return null;
	const iso = normalizeIso(expiresAt, null);
	if (!iso) throw new TypeError('Invalid expiresAt timestamp');
	return iso;
}

function sanitizeJson(value, fallback = {}) {
	if (value === undefined) return fallback;
	try {
		const encoded = JSON.stringify(value);
		if (encoded === undefined) return fallback;
		return JSON.parse(encoded);
	} catch {
		return fallback;
	}
}

function sanitizeObject(value) {
	const parsed = sanitizeJson(value, {});
	if (!isPlainObject(parsed)) return {};
	const out = {};
	for (const [key, val] of Object.entries(parsed)) {
		if (!unsafe_keys.has(key)) out[key] = val;
	}
	return out;
}

function sanitizeUser(raw) {
	if (!isPlainObject(raw)) return null;
	const telegramId = normalizeId(raw.telegram_id, { allowNegative: false });
	if (!telegramId) return null;

	const nowIso = new Date().toISOString();
	const row = {
		telegram_id: telegramId,
		username: normalizeText(raw.username, 64),
		first_name: normalizeText(raw.first_name, 128),
		last_name: normalizeText(raw.last_name, 128),
		is_registered: Boolean(raw.is_registered),
		channel_joined: Boolean(raw.channel_joined),
		channel_checked_at: normalizeIso(raw.channel_checked_at),
		is_banned: Boolean(raw.is_banned),
		user_limit: normalizeInt(raw.user_limit, 0),
		is_premium: Boolean(raw.is_premium),
		premium_expires_at: normalizeIso(raw.premium_expires_at),
		is_afk: Boolean(raw.is_afk),
		afk_reason: normalizeText(raw.afk_reason, 500),
		afk_since: normalizeIso(raw.afk_since),
		date_registered: normalizeIso(raw.date_registered, nowIso),
		last_active: normalizeIso(raw.last_active, nowIso),
	};

	const rowId = normalizeId(raw.id, { allowNegative: false });
	if (rowId) row.id = rowId;
	return row;
}

function sanitizeGroup(raw) {
	if (!isPlainObject(raw)) return null;
	const chatId = normalizeId(raw.chat_id, { allowNegative: true });
	if (!chatId) return null;
	return {
		chat_id: chatId,
		title: normalizeText(raw.title, 255),
		is_registered: Boolean(raw.is_registered),
		registered_by: normalizeId(raw.registered_by, { allowNegative: false }),
		date_registered: normalizeIso(raw.date_registered),
		group_limit: normalizeInt(raw.group_limit, 0),
		is_premium: Boolean(raw.is_premium),
		premium_expires_at: normalizeIso(raw.premium_expires_at),
		is_banned: Boolean(raw.is_banned),
		last_active: normalizeIso(raw.last_active, new Date().toISOString()),
		group_setting: sanitizeObject(raw.group_setting),
	};
}

function sanitizeBan(raw, storeKey) {
	if (!isPlainObject(raw)) return null;
	const isUser = storeKey === 'bannedUsers';
	const pk = isUser ? 'telegram_id' : 'chat_id';
	const id = normalizeId(raw[pk], { allowNegative: !isUser });
	if (!id) return null;
	return {
		[pk]: id,
		reason: normalizeText(raw.reason, 500),
		banned_by: normalizeId(raw.banned_by, { allowNegative: false }),
		banned_at: normalizeIso(raw.banned_at, new Date().toISOString()),
		expires_at: normalizeIso(raw.expires_at),
	};
}

function sanitizeBotState(raw) {
	if (!isPlainObject(raw)) return null;
	const key = normalizeText(raw.key, 128);
	if (!key || unsafe_keys.has(key)) return null;
	return {
		key,
		value: sanitizeJson(raw.value, {}) ?? {},
		updated_at: normalizeIso(raw.updated_at, new Date().toISOString()),
	};
}

const sanitizers = {
	users: sanitizeUser,
	groups: sanitizeGroup,
	bannedUsers: raw => sanitizeBan(raw, 'bannedUsers'),
	bannedGroups: raw => sanitizeBan(raw, 'bannedGroups'),
	botState: sanitizeBotState,
};

function toCloudRow(storeKey, row) {
	switch (storeKey) {
		case 'users':
			return {
				telegram_id: toPgId(row.telegram_id),
				username: row.username,
				first_name: row.first_name,
				last_name: row.last_name,
				is_registered: row.is_registered,
				channel_joined: row.channel_joined,
				channel_checked_at: row.channel_checked_at,
				is_banned: row.is_banned,
				user_limit: row.user_limit,
				is_premium: row.is_premium,
				premium_expires_at: row.premium_expires_at,
				is_afk: row.is_afk,
				afk_reason: row.afk_reason,
				afk_since: row.afk_since,
				date_registered: row.date_registered,
				last_active: row.last_active,
			};

		case 'groups':
			return {
				chat_id: toPgId(row.chat_id),
				title: row.title,
				is_registered: row.is_registered,
				registered_by: row.registered_by ? toPgId(row.registered_by) : null,
				date_registered: row.date_registered,
				group_limit: row.group_limit,
				is_premium: row.is_premium,
				premium_expires_at: row.premium_expires_at,
				is_banned: row.is_banned,
				last_active: row.last_active,
				group_setting: row.group_setting,
			};

		case 'bannedUsers':
			return {
				telegram_id: toPgId(row.telegram_id),
				reason: row.reason,
				banned_by: row.banned_by ? toPgId(row.banned_by) : null,
				banned_at: row.banned_at,
				expires_at: row.expires_at,
			};

		case 'bannedGroups':
			return {
				chat_id: toPgId(row.chat_id),
				reason: row.reason,
				banned_by: row.banned_by ? toPgId(row.banned_by) : null,
				banned_at: row.banned_at,
				expires_at: row.expires_at,
			};

		case 'botState':
			return {
				key: row.key,
				value: row.value,
				updated_at: row.updated_at,
			};
	}
}

function cloneRecord(storeKey, row) {
	if (!row) return null;

	if (storeKey === 'groups') {
		return { ...row, group_setting: structuredClone(row.group_setting) };
	}

	if (storeKey === 'botState') {
		return { ...row, value: structuredClone(row.value) };
	}

	return { ...row };
}

function makeDefaultUser(telegramId, profile = {}) {
	const nowIso = new Date().toISOString();
	return {
		telegram_id: telegramId,
		username: normalizeText(profile.username, 64),
		first_name: normalizeText(profile.first_name, 128),
		last_name: normalizeText(profile.last_name, 128),
		is_registered: false,
		channel_joined: false,
		channel_checked_at: null,
		is_banned: stores.bannedUsers.has(telegramId),
		user_limit: normalizeInt(limit.user.default, 0),
		is_premium: false,
		premium_expires_at: null,
		is_afk: false,
		afk_reason: null,
		afk_since: null,
		date_registered: nowIso,
		last_active: nowIso,
	};
}

function makeDefaultGroup(chatId, info = {}) {
	return {
		chat_id: chatId,
		title: normalizeText(info.title, 255),
		is_registered: false,
		registered_by: null,
		date_registered: null,
		group_limit: normalizeInt(limit.group.default, 0),
		is_premium: false,
		premium_expires_at: null,
		is_banned: stores.bannedGroups.has(chatId),
		last_active: new Date().toISOString(),
		group_setting: {},
	};
}

function hasDirty() {
	return store_keys.some(key => dirty[key].size > 0);
}

function isPendingCloudReset() {
	return Boolean(stores.botState.get(reset_state_key)?.value?.pendingCloud);
}

function totalRows() {
	return store_keys.reduce((sum, key) => sum + stores[key].size, 0);
}

function markDirty(storeKey, key, op = 'upsert') {
	dirty[storeKey].set(key, { op, seq: ++changeSeq });
	scheduleDiskWrite();
}

function clearDirtyIfMatch(storeKey, key, seq) {
	const current = dirty[storeKey].get(key);

	if (current && current.seq === seq) {
		dirty[storeKey].delete(key);
	}
}

function formatError(err) {
	const code = err?.code ? `${err.code}: ` : '';
	const msg = String(err?.message ?? err ?? 'unknown error').slice(0, 200);
	return `${code}${msg}`;
}

const isDataError = err => typeof err?.code === 'string' && data_err_re.test(err.code);

const createTimedFetch = timeoutMs => (input, init) => {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
	return fetch(input, { ...init, signal });
};

function createSupabaseClient() {
	if (!database.url || !database.key) {
		log.warning('Supabase credentials missing. Running database in local-only mode');
		return null;
	}

	try {
		const parsed = new URL(database.url);

		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
			log.warning('Invalid DB_URL protocol. Running database in local-only mode');
			return null;
		}
	} catch {
		log.warning('Malformed DB_URL. Running database in local-only mode');
		return null;
	}

	return createClient(database.url, database.key, {
		auth: {
			persistSession: false,
			autoRefreshToken: false,
			detectSessionInUrl: false,
		},
		global: {
			fetch: createTimedFetch(req_timeout_ms),
		},
	});
}

async function renameWithRetry(src, dest) {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await rename(src, dest);
			return;
		} catch (err) {
			const retryable =
				process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY');

			if (!retryable || attempt === 2) throw err;
			await new Promise(resolveDelay => setTimeout(resolveDelay, 50 * (attempt + 1)));
		}
	}
}

async function writeFileAtomic(dir, filename, content) {
	await mkdir(dir, { recursive: true });

	const destPath = join(dir, filename);
	const tmpPath = join(dir, `.${filename}.${process.pid}.${randomUUID()}.tmp`);
	try {
		const handle = await open(tmpPath, 'w');
		try {
			await handle.writeFile(content, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}

		await renameWithRetry(tmpPath, destPath);

		if (process.platform !== 'win32') {
			try {
				const dirHandle = await open(dir, 'r');
				try {
					await dirHandle.sync();
				} finally {
					await dirHandle.close();
				}
			} catch {
				log.warning('Failed writeFileAtomic');
			}
		}

		return destPath;
	} catch (err) {
		await unlink(tmpPath).catch(() => {});
		throw err;
	}
}

function buildSnapshot({ includeDirty = true } = {}) {
	const snapshot = {
		version: schema_version,
		savedAt: new Date().toISOString(),
	};

	for (const key of store_keys) {
		snapshot[key] = [...stores[key].values()];
	}

	if (includeDirty) {
		snapshot.dirty = {};
		for (const key of store_keys) {
			snapshot.dirty[key] = [...dirty[key].entries()].map(([id, entry]) => ({
				key: id,
				op: entry.op,
			}));
		}
	}

	return snapshot;
}

function applySnapshot(parsed, { restoreDirty = true } = {}) {
	if (!isPlainObject(parsed) || parsed.version !== schema_version) return false;

	for (const key of store_keys) {
		if (!Array.isArray(parsed[key])) return false;
	}

	for (const key of store_keys) {
		stores[key].clear();
		dirty[key].clear();
		const pk = table_meta[key].pk;
		for (const raw of parsed[key]) {
			const row = sanitizers[key](raw);
			if (row) stores[key].set(String(row[pk]), row);
		}
	}

	if (restoreDirty && isPlainObject(parsed.dirty)) {
		for (const key of store_keys) {
			const list = parsed.dirty[key];
			if (!Array.isArray(list)) continue;
			for (const entry of list) {
				if (!entry || typeof entry.key !== 'string') continue;
				if (entry.op !== 'upsert' && entry.op !== 'delete') continue;
				if (entry.op === 'upsert' && !stores[key].has(entry.key)) continue;
				dirty[key].set(entry.key, { op: entry.op, seq: ++changeSeq });
			}
		}
	}

	return true;
}

async function listBackupFiles() {
	try {
		const entries = await readdir(backup_dir);
		const files = [];
		for (const name of entries) {
			if (!backup_file_re.test(name)) continue;
			try {
				const fullPath = join(backup_dir, name);
				const info = await stat(fullPath);
				if (info.isFile()) files.push({ name, fullPath, mtimeMs: info.mtimeMs });
			} catch {}
		}

		files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
		return files;
	} catch {
		log.warning('Failed listBackupFiles');
		return [];
	}
}

async function cleanupStaleTemps() {
	const now = Date.now();

	for (const dir of [db_dir, backup_dir]) {
		try {
			const entries = await readdir(dir);
			await Promise.allSettled(
				entries
					.filter(name => temp_file_re.test(name))
					.map(async name => {
						const fullPath = join(dir, name);
						const info = await stat(fullPath);
						if (now - info.mtimeMs > stale_temp_ms) {
							await unlink(fullPath);
						}
					})
			);
		} catch {
			log.warning('Failed cleanupStaleTemps');
		}
	}
}

async function cleanupOldBackups() {
	const files = await listBackupFiles();
	if (files.length <= max_backups) return;
	await Promise.allSettled(files.slice(max_backups).map(file => unlink(file.fullPath)));
}

async function loadLocalWithRecovery() {
	try {
		const raw = await readFile(db_file, 'utf8');
		const parsed = JSON.parse(raw);
		if (applySnapshot(parsed, { restoreDirty: true })) {
			log.info(`Loaded local database (${totalRows()} rows)`);
			return;
		}
		throw new Error('Invalid local database snapshot format');
	} catch (err) {
		if (err?.code !== 'ENOENT') {
			log.warning(`Local database file unusable (${formatError(err)}), attempting recovery`);
			const corruptName = `database.corrupt.${TimeUtil.formatTime('YYYY-MM-DD_HH-mm-ss')}.json`;
			await rename(db_file, join(db_dir, corruptName)).catch(() => {});
		}
	}

	const backups = await listBackupFiles();

	for (const backup of backups) {
		try {
			const raw = await readFile(backup.fullPath, 'utf8');
			const parsed = JSON.parse(raw);
			if (applySnapshot(parsed, { restoreDirty: false })) {
				lastBackupAt = backup.mtimeMs;
				log.success(`Recovered local database from backup ${backup.name}`);
				return;
			}
		} catch {
			log.error(`Failed recovering local database from backup ${backup.name}`);
		}
	}
}

function scheduleDiskWrite() {
	if (closing || diskTimer) return;
	diskTimer = setTimeout(
		() => {
			diskTimer = null;
			saveLocal();
		},
		Math.max(50, Number(interval.diskDebounce) || 500)
	);
	diskTimer.unref?.();
}

export function saveLocal({ immediate = false } = {}) {
	if (immediate && diskTimer) {
		clearTimeout(diskTimer);
		diskTimer = null;
	}

	diskWriteChain = diskWriteChain.then(async () => {
		try {
			const payload = JSON.stringify(buildSnapshot({ includeDirty: true }));
			await writeFileAtomic(db_dir, 'database.json', payload);
		} catch (err) {
			log.error(`Failed to write local database: ${formatError(err)}`);
		}
	});

	return diskWriteChain;
}

export function backupDatabase({ label = 'auto', force = false } = {}) {
	if (backupPromise) return backupPromise;

	backupPromise = (async () => {
		if (!force && Date.now() - lastBackupAt < backup_interval_ms) {
			return { ok: true, skipped: true };
		}

		if (!force && totalRows() === 0) {
			return { ok: true, skipped: true };
		}

		const safeLabel =
			String(label)
				.toLowerCase()
				.replace(/[^a-z0-9-]/g, '')
				.slice(0, 24) || 'auto';
		const fileName = `nino_db_${TimeUtil.formatTime('YYYY-MM-DD_HH-mm-ss')}_${safeLabel}_${randomUUID().slice(0, 4)}.json`;

		try {
			const payload = JSON.stringify(buildSnapshot({ includeDirty: false }));
			const destPath = await writeFileAtomic(backup_dir, fileName, payload);
			lastBackupAt = Date.now();
			await cleanupOldBackups();
			log.info(`Database backup created: ${fileName}`);
			return { ok: true, path: destPath };
		} catch (err) {
			log.error(`Database backup failed: ${formatError(err)}`);
			return { ok: false, error: formatError(err) };
		}
	})().finally(() => {
		backupPromise = null;
	});

	return backupPromise;
}

async function fetchAllPages(storeKey, applyFilter = null) {
	const meta = table_meta[storeKey];
	const rows = [];
	let from = 0;

	while (true) {
		let query = supabase
			.from(meta.table)
			.select(meta.cols)
			.order(meta.order, { ascending: true });

		if (applyFilter) query = applyFilter(query);

		const { data, error } = await query.range(from, from + cloud_page_size - 1);
		if (error) throw error;
		if (!Array.isArray(data) || data.length === 0) break;

		rows.push(...data);
		if (data.length < cloud_page_size) break;
		from += cloud_page_size;
	}

	return rows;
}

function mergeRows(storeKey, rows) {
	const pk = table_meta[storeKey].pk;
	const sanitize = sanitizers[storeKey];
	let merged = 0;

	for (const raw of rows) {
		const row = sanitize(raw);
		if (!row) continue;
		const key = String(row[pk]);
		if (dirty[storeKey].has(key)) continue;
		stores[storeKey].set(key, row);
		merged++;
	}

	return merged;
}

async function hydrateFromCloud() {
	const inactiveDays = Math.max(1, Number(interval.inactiveUser) || 30);
	const cutoffIso = new Date(Date.now() - inactiveDays * day_ms).toISOString();
	const jobs = [
		['botState', null],
		['bannedUsers', null],
		['bannedGroups', null],
		['groups', null],
		['users', q => q.gte('last_active', cutoffIso)],
		['users', q => q.eq('is_afk', true)],
	];

	let failed = 0;

	for (const [storeKey, filter] of jobs) {
		try {
			const rows = await fetchAllPages(storeKey, filter);
			mergeRows(storeKey, rows);
		} catch (err) {
			failed++;
			lastSyncError = formatError(err);
			log.warning(
				`Supabase load skipped for ${table_meta[storeKey].table}: ${lastSyncError}`
			);
		}
	}

	if (failed === 0) {
		lastSyncError = null;
		log.success(
			`Supabase connected (${stores.users.size} users, ${stores.groups.size} groups)`
		);
	}
}

async function syncBanParentFlag(parentKey, pgIds, banned) {
	if (!pgIds.length) return null;

	const parentMeta = table_meta[parentKey];
	const { error } = await supabase
		.from(parentMeta.table)
		.update({ is_banned: banned })
		.in(parentMeta.pk, pgIds);
	return error;
}

async function syncTable(storeKey) {
	const meta = table_meta[storeKey];
	const upserts = [];
	const deletes = [];
	let synced = false;

	for (const [key, entry] of dirty[storeKey].entries()) {
		if (entry.op === 'delete') {
			deletes.push({ key, seq: entry.seq });
			continue;
		}

		const row = stores[storeKey].get(key);

		if (!row) {
			clearDirtyIfMatch(storeKey, key, entry.seq);
			synced = true;
			continue;
		}

		upserts.push({ key, seq: entry.seq, row: toCloudRow(storeKey, row) });
	}

	for (let i = 0; i < upserts.length; i += cloud_batch_size) {
		const chunk = upserts.slice(i, i + cloud_batch_size);
		const { error } = await supabase.from(meta.table).upsert(
			chunk.map(item => item.row),
			{ onConflict: meta.pk }
		);
		if (error) return { error, synced };

		if (meta.parent) {
			const activeBanIds = chunk
				.filter(item => stores[storeKey].has(item.key))
				.map(item => toPgId(item.key));
			const flagErr = await syncBanParentFlag(meta.parent, activeBanIds, true);
			if (flagErr) return { error: flagErr, synced };
		}

		for (const item of chunk) clearDirtyIfMatch(storeKey, item.key, item.seq);
		synced = true;
	}

	for (let i = 0; i < deletes.length; i += cloud_batch_size) {
		const chunk = deletes.slice(i, i + cloud_batch_size);
		const pgIds = chunk.map(item => (storeKey === 'botState' ? item.key : toPgId(item.key)));
		const { error } = await supabase.from(meta.table).delete().in(meta.pk, pgIds);
		if (error) return { error, synced };

		if (meta.parent) {
			const stillUnbanned = chunk
				.filter(item => !stores[storeKey].has(item.key))
				.map(item => toPgId(item.key));
			const flagErr = await syncBanParentFlag(meta.parent, stillUnbanned, false);
			if (flagErr) return { error: flagErr, synced };
		}

		for (const item of chunk) clearDirtyIfMatch(storeKey, item.key, item.seq);
		synced = true;
	}

	return { error: null, synced };
}

async function resetCloudLimits() {
	const nowIso = new Date().toISOString();
	const userDefault = normalizeInt(limit.user.default, 0);
	const userPremium = normalizeInt(limit.user.premium, userDefault);
	const groupDefault = normalizeInt(limit.group.default, 0);
	const groupPremium = normalizeInt(limit.group.premium, groupDefault);

	const steps = [
		supabase
			.from('users')
			.update({ user_limit: userDefault })
			.eq('is_premium', true)
			.lte('premium_expires_at', nowIso)
			.gt('user_limit', userDefault),

		supabase
			.from('users')
			.update({ is_premium: false, premium_expires_at: null })
			.eq('is_premium', true)
			.lte('premium_expires_at', nowIso),

		supabase
			.from('groups')
			.update({ group_limit: groupDefault })
			.eq('is_premium', true)
			.lte('premium_expires_at', nowIso)
			.gt('group_limit', groupDefault),

		supabase
			.from('groups')
			.update({ is_premium: false, premium_expires_at: null })
			.eq('is_premium', true)
			.lte('premium_expires_at', nowIso),

		supabase
			.from('users')
			.update({ user_limit: userDefault })
			.eq('is_premium', false)
			.lt('user_limit', userDefault),

		supabase
			.from('users')
			.update({ user_limit: userPremium })
			.eq('is_premium', true)
			.lt('user_limit', userPremium),

		supabase
			.from('groups')
			.update({ group_limit: groupDefault })
			.eq('is_premium', false)
			.lt('group_limit', groupDefault),

		supabase
			.from('groups')
			.update({ group_limit: groupPremium })
			.eq('is_premium', true)
			.lt('group_limit', groupPremium),
	];

	for (const query of steps) {
		const { error } = await query;
		if (error) return error;
	}

	return null;
}

export async function syncToCloud({ force = false } = {}) {
	if (!supabase) return { ok: true, localOnly: true };
	if (!force && !hasDirty() && !isPendingCloudReset()) return { ok: true, synced: 0 };

	if (syncPromise) {
		await syncPromise;
		if (!force || (!hasDirty() && !isPendingCloudReset())) {
			return { ok: !lastSyncError, error: lastSyncError };
		}
	}

	syncPromise = (async () => {
		let firstErr = null;
		let aborted = false;
		let syncedAny = false;
		const failedTables = new Set();

		for (const key of store_keys) {
			if (dirty[key].size === 0) continue;
			const { error: err, synced } = await syncTable(key);
			if (synced) syncedAny = true;
			if (err) {
				firstErr ??= err;
				failedTables.add(key);
				log.warning(
					`Supabase sync failed on ${table_meta[key].table}: ${formatError(err)}`
				);

				if (!isDataError(err)) {
					aborted = true;
					break;
				}
			}
		}

		if (
			!aborted &&
			!failedTables.has('users') &&
			!failedTables.has('groups') &&
			!failedTables.has('botState') &&
			isPendingCloudReset()
		) {
			const resetErr = await resetCloudLimits();

			if (resetErr) {
				firstErr ??= resetErr;
				log.warning(`Supabase daily limit reset failed: ${formatError(resetErr)}`);
			} else {
				const current = stores.botState.get(reset_state_key)?.value ?? {};
				setState(reset_state_key, {
					date: current.date ?? TimeUtil.getDateKey(),
					pendingCloud: false,
				});

				const { error: stateErr, synced } = await syncTable('botState');
				if (synced) syncedAny = true;
				if (stateErr) firstErr ??= stateErr;
			}
		}

		if (syncedAny) scheduleDiskWrite();

		if (firstErr) {
			syncFailures++;
			lastSyncError = formatError(firstErr);
			return { ok: false, error: lastSyncError };
		}

		if (syncFailures > 0) log.success('Supabase connection restored, dirty queue flushed');
		syncFailures = 0;
		lastSyncError = null;
		lastSyncAt = Date.now();
		return { ok: true };
	})().finally(() => {
		syncPromise = null;
		if (!closing) scheduleNextSync();
	});

	return syncPromise;
}

function scheduleNextSync() {
	if (closing) return;
	if (syncTimer) clearTimeout(syncTimer);
	if (!supabase) return;

	const baseMs = Math.max(2_000, Number(interval.cloudSync) || 10_000);
	const maxMs = Math.max(baseMs, Number(interval.maxTimeout) || 60_000);
	const delay = syncFailures > 0 ? Math.min(baseMs * 2 ** (syncFailures - 1), maxMs) : baseMs;

	syncTimer = setTimeout(() => {
		syncTimer = null;
		syncToCloud().catch(err => log.error(`Sync loop error: ${formatError(err)}`));
	}, delay);
	syncTimer.unref?.();
}

function syncPremiumExpiry(record, storeKey) {
	if (!record?.is_premium || !record.premium_expires_at) return false;
	const expMs = Date.parse(record.premium_expires_at);
	if (!Number.isFinite(expMs) || expMs > Date.now()) return false;

	const isUser = storeKey === 'users';
	const defaultQuota = normalizeInt(isUser ? limit.user.default : limit.group.default, 0);
	const quotaField = isUser ? 'user_limit' : 'group_limit';
	const key = isUser ? record.telegram_id : record.chat_id;

	record.is_premium = false;
	record.premium_expires_at = null;

	if (record[quotaField] > defaultQuota) record[quotaField] = defaultQuota;
	markDirty(storeKey, key, 'upsert');
	return true;
}

function expireCachedBans() {
	for (const [id, ban] of [...stores.bannedUsers.entries()]) {
		if (ban.expires_at && Date.parse(ban.expires_at) <= Date.now()) unbanUser(id);
	}

	for (const [id, ban] of [...stores.bannedGroups.entries()]) {
		if (ban.expires_at && Date.parse(ban.expires_at) <= Date.now()) unbanGroup(id);
	}
}

function expireCachedPremiums() {
	for (const user of stores.users.values()) syncPremiumExpiry(user, 'users');
	for (const group of stores.groups.values()) syncPremiumExpiry(group, 'groups');
}

function pruneInactiveUsers() {
	if (!supabase) return 0;
	const inactiveDays = Math.max(1, Number(interval.inactiveUser) || 30);
	const cutoffMs = Date.now() - inactiveDays * day_ms;
	let removed = 0;

	for (const [id, user] of [...stores.users.entries()]) {
		if (dirty.users.has(id) || user.is_afk) continue;
		if (Date.parse(user.last_active) < cutoffMs) {
			stores.users.delete(id);
			removed++;
		}
	}

	return removed;
}

function scheduleMaintenance() {
	if (closing) return;
	if (maintenanceTimer) clearTimeout(maintenanceTimer);

	maintenanceTimer = setTimeout(async () => {
		maintenanceTimer = null;
		expireCachedBans();
		expireCachedPremiums();
		pruneInactiveUsers();
		await backupDatabase({ label: 'auto' });
		scheduleMaintenance();
	}, backup_interval_ms);
	maintenanceTimer.unref?.();
}

function scheduleMidnightReset() {
	if (closing) return;
	if (midnightTimer) clearTimeout(midnightTimer);

	const delay = Math.max(5_000, TimeUtil.msUntilMidnight() + 2_000);
	midnightTimer = setTimeout(() => {
		midnightTimer = null;
		resetDailyLimits()
			.catch(err => log.error(`Daily limit reset error: ${formatError(err)}`))
			.finally(() => scheduleMidnightReset());
	}, delay);
	midnightTimer.unref?.();
}

function clearAllTimers() {
	for (const timer of [diskTimer, syncTimer, maintenanceTimer, midnightTimer]) {
		if (timer) clearTimeout(timer);
	}

	diskTimer = null;
	syncTimer = null;
	maintenanceTimer = null;
	midnightTimer = null;
}

export async function resetDailyLimits({ force = false, skipSync = false } = {}) {
	const todayKey = TimeUtil.getDateKey();
	const current = stores.botState.get(reset_state_key)?.value;
	if (!force && current?.date === todayKey && !current?.pendingCloud) {
		return { ok: true, skipped: true, date: todayKey };
	}

	expireCachedPremiums();

	let usersReset = 0;
	let groupsReset = 0;

	for (const user of stores.users.values()) {
		const target = normalizeInt(user.is_premium ? limit.user.premium : limit.user.default, 0);

		if (user.user_limit < target) {
			user.user_limit = target;
			markDirty('users', user.telegram_id, 'upsert');
			usersReset++;
		}
	}

	for (const group of stores.groups.values()) {
		const target = normalizeInt(
			group.is_premium ? limit.group.premium : limit.group.default,
			0
		);
		if (group.group_limit < target) {
			group.group_limit = target;
			markDirty('groups', group.chat_id, 'upsert');
			groupsReset++;
		}
	}

	setState(reset_state_key, { date: todayKey, pendingCloud: Boolean(supabase) });
	log.info(`Daily limits reset for ${todayKey} (${usersReset} users, ${groupsReset} groups)`);

	if (supabase && !skipSync) {
		await syncToCloud({ force: true });
	}

	return { ok: true, date: todayKey, usersReset, groupsReset };
}

export function initDatabase() {
	if (initialized) return Promise.resolve(getDbStats());
	if (initPromise) return initPromise;

	closing = false;
	initPromise = (async () => {
		await mkdir(db_dir, { recursive: true });
		await mkdir(backup_dir, { recursive: true });
		await cleanupStaleTemps();
		await loadLocalWithRecovery();

		const existingBackups = await listBackupFiles();
		if (existingBackups.length > 0 && lastBackupAt === 0) {
			lastBackupAt = existingBackups[0].mtimeMs;
		}

		if (!supabase) supabase = createSupabaseClient();
		if (supabase) await hydrateFromCloud();

		const todayKey = TimeUtil.getDateKey();
		const resetMeta = stores.botState.get(reset_state_key)?.value;
		if (!resetMeta?.date) {
			setState(reset_state_key, { date: todayKey, pendingCloud: false });
		} else if (resetMeta.date < todayKey || resetMeta.pendingCloud) {
			await resetDailyLimits({ skipSync: true });
		}

		expireCachedBans();
		expireCachedPremiums();
		await saveLocal({ immediate: true });

		if (supabase && (hasDirty() || isPendingCloudReset())) {
			await syncToCloud({ force: true });
		}

		await backupDatabase({ label: 'boot' });

		initialized = true;
		scheduleNextSync();
		scheduleMaintenance();
		scheduleMidnightReset();

		return getDbStats();
	})().catch(err => {
		initPromise = null;
		throw err;
	});

	return initPromise;
}

export async function closeDatabase() {
	if (closing) return;
	closing = true;
	clearAllTimers();

	await saveLocal({ immediate: true });

	if (supabase && (hasDirty() || isPendingCloudReset())) {
		let timer;
		try {
			await Promise.race([
				syncToCloud({ force: true }),
				new Promise(resolveStop => {
					timer = setTimeout(() => {
						log.warning(
							'Database shutdown sync timed out; unsynced changes kept on disk'
						);
						resolveStop();
					}, shutdown_sync_ms);
					timer.unref?.();
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	if (backupPromise) await backupPromise;
	await saveLocal({ immediate: true });
	log.info('Database closed cleanly');
}

export function getUser(telegramId) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return null;
	const user = stores.users.get(id);
	if (!user) return null;
	syncPremiumExpiry(user, 'users');
	return cloneRecord('users', user);
}

async function fetchRowFromCloud(storeKey, id) {
	const meta = table_meta[storeKey];
	const { data, error } = await supabase
		.from(meta.table)
		.select(meta.cols)
		.eq(meta.pk, toPgId(id))
		.maybeSingle();

	if (error) throw error;
	return data ? sanitizers[storeKey](data) : null;
}

function applyUserProfile(target, input, touch) {
	let changed = false;

	if (input && typeof input === 'object') {
		for (const field of ['username', 'first_name', 'last_name']) {
			if (!Object.hasOwn(input, field)) continue;
			const nextVal = normalizeText(input[field], field === 'username' ? 64 : 128);
			if (target[field] !== nextVal) {
				target[field] = nextVal;
				changed = true;
			}
		}
	}

	if (touch) {
		const activeWindow = Math.max(10_000, Number(interval.activeUpdate) || 300_000);
		if (Date.now() - Date.parse(target.last_active) >= activeWindow) {
			target.last_active = new Date().toISOString();
			changed = true;
		}
	}

	return changed;
}

export async function ensureUser(fromOrId, { touch = true } = {}) {
	const isObj = fromOrId !== null && typeof fromOrId === 'object';
	const id = normalizeId(isObj ? (fromOrId.id ?? fromOrId.telegram_id) : fromOrId, {
		allowNegative: false,
	});
	if (!id) return null;

	let user = stores.users.get(id);
	if (user) {
		syncPremiumExpiry(user, 'users');
		if (applyUserProfile(user, isObj ? fromOrId : null, touch)) {
			markDirty('users', id, 'upsert');
		}
		return cloneRecord('users', user);
	}

	if (supabase) {
		let pending = pendingFetches.users.get(id);
		if (!pending) {
			pending = fetchRowFromCloud('users', id).finally(() => pendingFetches.users.delete(id));
			pendingFetches.users.set(id, pending);
		}

		try {
			const remote = await pending;
			user = stores.users.get(id);
			if (!user) {
				if (remote) {
					user = remote;
					stores.users.set(id, user);
				} else {
					user = makeDefaultUser(id, isObj ? fromOrId : {});
					stores.users.set(id, user);
					markDirty('users', id, 'upsert');
				}
			}
		} catch (err) {
			log.warning(`Supabase fetch failed for user ${id}: ${formatError(err)}`);
			return {
				...makeDefaultUser(id, isObj ? fromOrId : {}),
				user_limit: 0,
				_degraded: true,
			};
		}
	} else {
		user = makeDefaultUser(id, isObj ? fromOrId : {});
		stores.users.set(id, user);
		markDirty('users', id, 'upsert');
	}

	syncPremiumExpiry(user, 'users');

	if (applyUserProfile(user, isObj ? fromOrId : null, touch)) {
		markDirty('users', id, 'upsert');
	}

	return cloneRecord('users', user);
}

export function updateUser(telegramId, patch = {}) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id || !isPlainObject(patch)) return null;

	let user = stores.users.get(id);

	if (!user) {
		if (supabase) {
			log.warning(`Skipped updateUser for uncached user ${id}; call ensureUser first`);
			return null;
		}
		user = makeDefaultUser(id);
		stores.users.set(id, user);
	}

	let changed = false;

	const assign = (field, nextVal) => {
		if (user[field] !== nextVal) {
			user[field] = nextVal;
			changed = true;
		}
	};

	if (Object.hasOwn(patch, 'username')) assign('username', normalizeText(patch.username, 64));
	if (Object.hasOwn(patch, 'first_name')) {
		assign('first_name', normalizeText(patch.first_name, 128));
	}

	if (Object.hasOwn(patch, 'last_name')) assign('last_name', normalizeText(patch.last_name, 128));
	if (Object.hasOwn(patch, 'is_registered'))
		assign('is_registered', Boolean(patch.is_registered));
	if (Object.hasOwn(patch, 'channel_joined')) {
		assign('channel_joined', Boolean(patch.channel_joined));
	}

	if (Object.hasOwn(patch, 'channel_checked_at')) {
		assign('channel_checked_at', normalizeIso(patch.channel_checked_at));
	}

	if (Object.hasOwn(patch, 'is_banned')) assign('is_banned', Boolean(patch.is_banned));
	if (Object.hasOwn(patch, 'user_limit')) {
		assign('user_limit', normalizeInt(patch.user_limit, user.user_limit));
	}

	if (Object.hasOwn(patch, 'is_premium')) assign('is_premium', Boolean(patch.is_premium));
	if (Object.hasOwn(patch, 'premium_expires_at')) {
		assign('premium_expires_at', normalizeIso(patch.premium_expires_at));
	}

	if (Object.hasOwn(patch, 'is_afk')) assign('is_afk', Boolean(patch.is_afk));
	if (Object.hasOwn(patch, 'afk_reason'))
		assign('afk_reason', normalizeText(patch.afk_reason, 500));
	if (Object.hasOwn(patch, 'afk_since')) assign('afk_since', normalizeIso(patch.afk_since));
	if (Object.hasOwn(patch, 'date_registered')) {
		assign('date_registered', normalizeIso(patch.date_registered, user.date_registered));
	}

	if (Object.hasOwn(patch, 'last_active')) {
		assign('last_active', normalizeIso(patch.last_active, user.last_active));
	}

	if (changed) markDirty('users', id, 'upsert');
	return cloneRecord('users', user);
}

export function setUserRegistered(telegramId, registered = true) {
	return updateUser(telegramId, {
		is_registered: Boolean(registered),
		...(registered ? { date_registered: new Date().toISOString() } : {}),
	});
}

export function setUserPremium(telegramId, isPremium, expiresAt = null) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return null;

	const current = stores.users.get(id);
	if (!current && supabase) {
		log.warning(`Skipped setUserPremium for uncached user ${id}; call ensureUser first`);
		return null;
	}

	const active = Boolean(isPremium);
	const expIso = active ? parseRequiredExpiry(expiresAt) : null;
	const base = current ?? makeDefaultUser(id);
	const defaultQuota = normalizeInt(limit.user.default, 0);
	const premiumQuota = normalizeInt(limit.user.premium, defaultQuota);
	const nextLimit = active
		? Math.max(base.user_limit, premiumQuota)
		: Math.min(base.user_limit, defaultQuota);

	return updateUser(id, {
		is_premium: active,
		premium_expires_at: expIso,
		user_limit: nextLimit,
	});
}

export function setUserChannelStatus(telegramId, joined) {
	return updateUser(telegramId, {
		channel_joined: Boolean(joined),
		channel_checked_at: new Date().toISOString(),
	});
}

export function setUserAfk(telegramId, isAfk, reason = null) {
	const active = Boolean(isAfk);
	return updateUser(telegramId, {
		is_afk: active,
		afk_reason: active ? normalizeText(reason, 500) : null,
		afk_since: active ? new Date().toISOString() : null,
	});
}

export function getAfkUsers() {
	const list = [];
	for (const user of stores.users.values()) {
		if (user.is_afk) list.push(cloneRecord('users', user));
	}

	return list;
}

export function consumeUserLimit(telegramId, amount = 1) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return { ok: false, remaining: 0, reason: 'INVALID_ID' };

	const user = stores.users.get(id);
	if (!user) return { ok: false, remaining: 0, reason: 'NOT_FOUND' };

	syncPremiumExpiry(user, 'users');
	const cost = normalizeInt(amount, 0);
	if (cost <= 0) return { ok: true, remaining: user.user_limit };
	if (user.user_limit < cost) {
		return { ok: false, remaining: user.user_limit, reason: 'LIMIT_EXCEEDED' };
	}

	user.user_limit -= cost;
	markDirty('users', id, 'upsert');
	return { ok: true, remaining: user.user_limit };
}

export function addUserLimit(telegramId, amount) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id || !Number.isFinite(Number(amount))) return null;
	const user = stores.users.get(id);
	if (!user && supabase) {
		log.warning(`Skipped addUserLimit for uncached user ${id}; call ensureUser first`);
		return null;
	}

	const base = user ?? makeDefaultUser(id);
	const nextLimit = Math.max(
		0,
		Math.min(max_pg_int, base.user_limit + Math.trunc(Number(amount)))
	);
	return updateUser(id, { user_limit: nextLimit });
}

export function getGroup(chatId) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return null;
	const group = stores.groups.get(id);
	if (!group) return null;
	syncPremiumExpiry(group, 'groups');
	return cloneRecord('groups', group);
}

function applyGroupInfo(target, input, touch) {
	let changed = false;

	if (input && typeof input === 'object' && Object.hasOwn(input, 'title')) {
		const nextTitle = normalizeText(input.title, 255);
		if (target.title !== nextTitle) {
			target.title = nextTitle;
			changed = true;
		}
	}

	if (touch) {
		const activeWindow = Math.max(10_000, Number(interval.activeUpdate) || 300_000);
		if (Date.now() - Date.parse(target.last_active) >= activeWindow) {
			target.last_active = new Date().toISOString();
			changed = true;
		}
	}

	return changed;
}

export async function ensureGroup(chatOrId, { touch = true } = {}) {
	const isObj = chatOrId !== null && typeof chatOrId === 'object';
	const id = normalizeId(isObj ? (chatOrId.id ?? chatOrId.chat_id) : chatOrId, {
		allowNegative: true,
	});

	if (!id) return null;

	let group = stores.groups.get(id);
	if (group) {
		syncPremiumExpiry(group, 'groups');
		if (applyGroupInfo(group, isObj ? chatOrId : null, touch)) {
			markDirty('groups', id, 'upsert');
		}
		return cloneRecord('groups', group);
	}

	if (supabase) {
		let pending = pendingFetches.groups.get(id);
		if (!pending) {
			pending = fetchRowFromCloud('groups', id).finally(() =>
				pendingFetches.groups.delete(id)
			);
			pendingFetches.groups.set(id, pending);
		}

		try {
			const remote = await pending;
			group = stores.groups.get(id);
			if (!group) {
				if (remote) {
					group = remote;
					stores.groups.set(id, group);
				} else {
					group = makeDefaultGroup(id, isObj ? chatOrId : {});
					stores.groups.set(id, group);
					markDirty('groups', id, 'upsert');
				}
			}
		} catch (err) {
			log.warning(`Supabase fetch failed for group ${id}: ${formatError(err)}`);
			return {
				...makeDefaultGroup(id, isObj ? chatOrId : {}),
				group_limit: 0,
				_degraded: true,
			};
		}
	} else {
		group = makeDefaultGroup(id, isObj ? chatOrId : {});
		stores.groups.set(id, group);
		markDirty('groups', id, 'upsert');
	}

	syncPremiumExpiry(group, 'groups');

	if (applyGroupInfo(group, isObj ? chatOrId : null, touch)) {
		markDirty('groups', id, 'upsert');
	}
	return cloneRecord('groups', group);
}

export function updateGroup(chatId, patch = {}) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id || !isPlainObject(patch)) return null;

	let group = stores.groups.get(id);
	if (!group) {
		if (supabase) {
			log.warning(`Skipped updateGroup for uncached group ${id}; call ensureGroup first`);
			return null;
		}
		group = makeDefaultGroup(id);
		stores.groups.set(id, group);
	}

	let changed = false;
	const assign = (field, nextVal) => {
		if (group[field] !== nextVal) {
			group[field] = nextVal;
			changed = true;
		}
	};

	if (Object.hasOwn(patch, 'title')) assign('title', normalizeText(patch.title, 255));
	if (Object.hasOwn(patch, 'is_registered'))
		assign('is_registered', Boolean(patch.is_registered));
	if (Object.hasOwn(patch, 'registered_by')) {
		assign('registered_by', normalizeId(patch.registered_by, { allowNegative: false }));
	}

	if (Object.hasOwn(patch, 'date_registered')) {
		assign('date_registered', normalizeIso(patch.date_registered));
	}

	if (Object.hasOwn(patch, 'group_limit')) {
		assign('group_limit', normalizeInt(patch.group_limit, group.group_limit));
	}

	if (Object.hasOwn(patch, 'is_premium')) assign('is_premium', Boolean(patch.is_premium));
	if (Object.hasOwn(patch, 'premium_expires_at')) {
		assign('premium_expires_at', normalizeIso(patch.premium_expires_at));
	}

	if (Object.hasOwn(patch, 'is_banned')) assign('is_banned', Boolean(patch.is_banned));
	if (Object.hasOwn(patch, 'last_active')) {
		assign('last_active', normalizeIso(patch.last_active, group.last_active));
	}

	if (Object.hasOwn(patch, 'group_setting')) {
		group.group_setting = sanitizeObject(patch.group_setting);
		changed = true;
	}

	if (changed) markDirty('groups', id, 'upsert');
	return cloneRecord('groups', group);
}

export function setGroupRegistered(chatId, registeredBy, registered = true) {
	const active = Boolean(registered);
	return updateGroup(chatId, {
		is_registered: active,
		registered_by: active ? normalizeId(registeredBy, { allowNegative: false }) : null,
		date_registered: active ? new Date().toISOString() : null,
	});
}

export function setGroupPremium(chatId, isPremium, expiresAt = null) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return null;
	const current = stores.groups.get(id);
	if (!current && supabase) {
		log.warning(`Skipped setGroupPremium for uncached group ${id}; call ensureGroup first`);
		return null;
	}

	const active = Boolean(isPremium);
	const expIso = active ? parseRequiredExpiry(expiresAt) : null;
	const base = current ?? makeDefaultGroup(id);
	const defaultQuota = normalizeInt(limit.group.default, 0);
	const premiumQuota = normalizeInt(limit.group.premium, defaultQuota);
	const nextLimit = active
		? Math.max(base.group_limit, premiumQuota)
		: Math.min(base.group_limit, defaultQuota);

	return updateGroup(id, {
		is_premium: active,
		premium_expires_at: expIso,
		group_limit: nextLimit,
	});
}

export function setGroupSetting(chatId, keyOrPatch, value) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return null;

	const current = stores.groups.get(id);
	if (!current && supabase) {
		log.warning(`Skipped setGroupSetting for uncached group ${id}; call ensureGroup first`);
		return null;
	}

	const next = { ...(current?.group_setting ?? {}) };

	if (typeof keyOrPatch === 'string') {
		if (!keyOrPatch || unsafe_keys.has(keyOrPatch)) return null;
		next[keyOrPatch] = sanitizeJson(value, null);
	} else if (isPlainObject(keyOrPatch)) {
		Object.assign(next, sanitizeObject(keyOrPatch));
	} else {
		return null;
	}

	return updateGroup(id, { group_setting: next });
}

export function consumeGroupLimit(chatId, amount = 1) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return { ok: false, remaining: 0, reason: 'INVALID_ID' };

	const group = stores.groups.get(id);
	if (!group) return { ok: false, remaining: 0, reason: 'NOT_FOUND' };

	syncPremiumExpiry(group, 'groups');
	const cost = normalizeInt(amount, 0);
	if (cost <= 0) return { ok: true, remaining: group.group_limit };
	if (group.group_limit < cost) {
		return { ok: false, remaining: group.group_limit, reason: 'LIMIT_EXCEEDED' };
	}

	group.group_limit -= cost;
	markDirty('groups', id, 'upsert');
	return { ok: true, remaining: group.group_limit };
}

export function addGroupLimit(chatId, amount) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id || !Number.isFinite(Number(amount))) return null;
	const group = stores.groups.get(id);
	if (!group && supabase) {
		log.warning(`Skipped addGroupLimit for uncached group ${id}; call ensureGroup first`);
		return null;
	}

	const base = group ?? makeDefaultGroup(id);
	const nextLimit = Math.max(
		0,
		Math.min(max_pg_int, base.group_limit + Math.trunc(Number(amount)))
	);

	return updateGroup(id, { group_limit: nextLimit });
}

export function getBannedUser(telegramId) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return null;
	const ban = stores.bannedUsers.get(id);
	if (!ban) return null;
	if (ban.expires_at && Date.parse(ban.expires_at) <= Date.now()) {
		unbanUser(id);
		return null;
	}

	return cloneRecord('bannedUsers', ban);
}

export function isUserBanned(telegramId) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return false;
	return Boolean(getBannedUser(id) || stores.users.get(id)?.is_banned);
}

export function banUser(telegramId, { reason = null, bannedBy = null, expiresAt = null } = {}) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return null;

	const expIso = parseRequiredExpiry(expiresAt);
	if (expIso && Date.parse(expIso) <= Date.now()) {
		unbanUser(id);
		return null;
	}

	const record = {
		telegram_id: id,
		reason: normalizeText(reason, 500),
		banned_by: normalizeId(bannedBy, { allowNegative: false }),
		banned_at: new Date().toISOString(),
		expires_at: expIso,
	};

	stores.bannedUsers.set(id, record);
	markDirty('bannedUsers', id, 'upsert');

	const user = stores.users.get(id);
	if (user && !user.is_banned) {
		user.is_banned = true;
		markDirty('users', id, 'upsert');
	}

	return cloneRecord('bannedUsers', record);
}

export function unbanUser(telegramId) {
	const id = normalizeId(telegramId, { allowNegative: false });
	if (!id) return false;

	const hadBan = stores.bannedUsers.delete(id);
	const user = stores.users.get(id);
	const hadFlag = Boolean(user?.is_banned);

	if (hadBan || supabase) markDirty('bannedUsers', id, 'delete');
	if (user && hadFlag) {
		user.is_banned = false;
		markDirty('users', id, 'upsert');
	}

	return hadBan || hadFlag;
}

export function getBannedGroup(chatId) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return null;
	const ban = stores.bannedGroups.get(id);
	if (!ban) return null;
	if (ban.expires_at && Date.parse(ban.expires_at) <= Date.now()) {
		unbanGroup(id);
		return null;
	}

	return cloneRecord('bannedGroups', ban);
}

export function isGroupBanned(chatId) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return false;
	return Boolean(getBannedGroup(id) || stores.groups.get(id)?.is_banned);
}

export function banGroup(chatId, { reason = null, bannedBy = null, expiresAt = null } = {}) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return null;

	const expIso = parseRequiredExpiry(expiresAt);
	if (expIso && Date.parse(expIso) <= Date.now()) {
		unbanGroup(id);
		return null;
	}

	const record = {
		chat_id: id,
		reason: normalizeText(reason, 500),
		banned_by: normalizeId(bannedBy, { allowNegative: false }),
		banned_at: new Date().toISOString(),
		expires_at: expIso,
	};

	stores.bannedGroups.set(id, record);
	markDirty('bannedGroups', id, 'upsert');

	const group = stores.groups.get(id);
	if (group && !group.is_banned) {
		group.is_banned = true;
		markDirty('groups', id, 'upsert');
	}

	return cloneRecord('bannedGroups', record);
}

export function unbanGroup(chatId) {
	const id = normalizeId(chatId, { allowNegative: true });
	if (!id) return false;

	const hadBan = stores.bannedGroups.delete(id);
	const group = stores.groups.get(id);
	const hadFlag = Boolean(group?.is_banned);

	if (hadBan || supabase) markDirty('bannedGroups', id, 'delete');
	if (group && hadFlag) {
		group.is_banned = false;
		markDirty('groups', id, 'upsert');
	}

	return hadBan || hadFlag;
}

export function getState(key, fallback = null) {
	const cleanKey = normalizeText(key, 128);
	if (!cleanKey || unsafe_keys.has(cleanKey)) return fallback;
	const entry = stores.botState.get(cleanKey);
	return entry ? structuredClone(entry.value) : fallback;
}

export function setState(key, value) {
	const cleanKey = normalizeText(key, 128);
	if (!cleanKey || unsafe_keys.has(cleanKey)) return null;

	const record = {
		key: cleanKey,
		value: sanitizeJson(value, {}) ?? {},
		updated_at: new Date().toISOString(),
	};

	stores.botState.set(cleanKey, record);
	markDirty('botState', cleanKey, 'upsert');
	return cloneRecord('botState', record);
}

export function deleteState(key) {
	const cleanKey = normalizeText(key, 128);
	if (!cleanKey || unsafe_keys.has(cleanKey)) return false;

	const existed = stores.botState.delete(cleanKey);
	if (existed || supabase) markDirty('botState', cleanKey, 'delete');
	return existed;
}

export function isCloudConnected() {
	return Boolean(supabase && syncFailures === 0 && !lastSyncError);
}

export function getDbStats() {
	return {
		initialized,
		cloudEnabled: Boolean(supabase),
		cloudConnected: isCloudConnected(),
		users: stores.users.size,
		groups: stores.groups.size,
		bannedUsers: stores.bannedUsers.size,
		bannedGroups: stores.bannedGroups.size,
		botState: stores.botState.size,
		dirty: {
			users: dirty.users.size,
			groups: dirty.groups.size,
			bannedUsers: dirty.bannedUsers.size,
			bannedGroups: dirty.bannedGroups.size,
			botState: dirty.botState.size,
		},
		syncFailures,
		lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
		lastBackupAt: lastBackupAt ? new Date(lastBackupAt).toISOString() : null,
		lastSyncError,
	};
}

export const db = {
	initDatabase,
	closeDatabase,
	saveLocal,
	syncToCloud,
	backupDatabase,
	resetDailyLimits,
	isCloudConnected,
	getDbStats,
	getUser,
	ensureUser,
	updateUser,
	setUserRegistered,
	setUserPremium,
	setUserChannelStatus,
	setUserAfk,
	getAfkUsers,
	consumeUserLimit,
	addUserLimit,
	getGroup,
	ensureGroup,
	updateGroup,
	setGroupRegistered,
	setGroupPremium,
	setGroupSetting,
	consumeGroupLimit,
	addGroupLimit,
	getBannedUser,
	isUserBanned,
	banUser,
	unbanUser,
	getBannedGroup,
	isGroupBanned,
	banGroup,
	unbanGroup,
	getState,
	setState,
	deleteState,
};

export default db;
