/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

import { log } from '#lib/logger.js';

export class AdvMap extends Map {
	maxSize;
	ttl;
	name;
	sweepInterval;
	onEvict;
	#expires = null;
	#sweepTimer = null;

	constructor(options = {}) {
		super();
		const rawTtl = Number(options.ttl);
		const rawSweep = Number(options.sweepInterval ?? 60_000);
		this.maxSize = Math.max(0, Math.floor(Number(options.maxSize) || 0));
		this.ttl = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 0;
		this.name = options.name ?? 'UnnamedCache';
		this.sweepInterval = Number.isFinite(rawSweep) && rawSweep > 0 ? rawSweep : 0;
		this.onEvict = options.onEvict ?? null;
	}

	#ensureExpires() {
		if (!this.#expires) {
			this.#expires = new Map();
		}
		if (this.sweepInterval > 0 && !this.#sweepTimer) {
			this.#startSweeper();
		}
	}

	#isExpired(key, now = Date.now()) {
		if (!this.#expires) return false;
		const expiresAt = this.#expires.get(key);
		return expiresAt !== undefined && now >= expiresAt;
	}

	#evict(key, reason) {
		const existed = super.has(key);
		const value = super.get(key);
		this.delete(key);

		if (existed && typeof this.onEvict === 'function') {
			try {
				this.onEvict(key, value, reason);
			} catch (err) {
				const errorMsg = err instanceof Error ? err.message : String(err);
				log.error(`Cache ${this.name} eviction error: ${errorMsg}`);
			}
		}

		return existed;
	}

	#stopSweeper() {
		if (!this.#sweepTimer) return;
		clearInterval(this.#sweepTimer);
		this.#sweepTimer = null;
	}

	#startSweeper() {
		this.#stopSweeper();

		this.#sweepTimer = setInterval(() => {
			this.purgeExpired('SWEEP_CLEANUP');
		}, this.sweepInterval);

		this.#sweepTimer.unref();
	}

	purgeExpired(reason = 'SWEEP_CLEANUP') {
		if (!this.#expires || this.#expires.size === 0) return 0;

		const now = Date.now();
		let removed = 0;

		for (const [key, expiresAt] of this.#expires.entries()) {
			if (now >= expiresAt && this.#evict(key, reason)) {
				removed++;
			}
		}

		return removed;
	}

	has(key) {
		if (!super.has(key)) return false;
		if (this.#isExpired(key)) {
			this.#evict(key, 'TTL_EXPIRED');
			return false;
		}
		return true;
	}

	set(key, value, ttlMs) {
		if (super.has(key)) {
			if (this.#isExpired(key)) {
				this.#evict(key, 'TTL_EXPIRED');
			} else {
				super.delete(key);
				this.#expires?.delete(key);
			}
		} else if (this.maxSize > 0 && this.size >= this.maxSize) {
			const next = super.keys().next();
			if (!next.done) {
				const reason = this.#isExpired(next.value) ? 'TTL_EXPIRED' : 'MAX_SIZE_REACHED';
				this.#evict(next.value, reason);
			}
		}

		const rawTtl = ttlMs === undefined ? this.ttl : Number(ttlMs);
		const entryTtl = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : 0;
		if (entryTtl > 0) {
			this.#ensureExpires();
			this.#expires.set(key, Date.now() + entryTtl);
		}

		return super.set(key, value);
	}

	get(key) {
		if (!this.has(key)) return undefined;

		const value = super.get(key);
		if (this.maxSize > 0) {
			super.delete(key);
			super.set(key, value);
		}

		return value;
	}

	peek(key) {
		if (!this.has(key)) return undefined;
		return super.get(key);
	}

	delete(key) {
		this.#expires?.delete(key);
		return super.delete(key);
	}

	clear() {
		this.#stopSweeper();
		this.#expires?.clear();
		super.clear();
	}

	*#liveEntries() {
		const now = Date.now();
		for (const [key, value] of super.entries()) {
			if (this.#isExpired(key, now)) {
				this.#evict(key, 'TTL_EXPIRED');
				continue;
			}
			yield [key, value];
		}
	}

	*#liveKeys() {
		for (const [key] of this.#liveEntries()) {
			yield key;
		}
	}

	*#liveValues() {
		for (const [, value] of this.#liveEntries()) {
			yield value;
		}
	}

	entries() {
		if (!this.#expires || this.#expires.size === 0) {
			return super.entries();
		}
		return this.#liveEntries();
	}

	keys() {
		if (!this.#expires || this.#expires.size === 0) {
			return super.keys();
		}
		return this.#liveKeys();
	}

	values() {
		if (!this.#expires || this.#expires.size === 0) {
			return super.values();
		}
		return this.#liveValues();
	}

	[Symbol.iterator]() {
		return this.entries();
	}

	forEach(callback, thisArg) {
		for (const [key, value] of this.entries()) {
			callback.call(thisArg, value, key, this);
		}
	}

	destroy() {
		this.clear();
	}
}

class ManageCache {
	caches = new Map();

	createCache(name, options = {}) {
		const cacheName = String(name || 'UnnamedCache');
		const existing = this.caches.get(cacheName);
		if (existing) return existing;

		const cache = new AdvMap({ ...options, name: cacheName });
		this.caches.set(cacheName, cache);
		return cache;
	}

	getCache(name) {
		return this.caches.get(name);
	}

	deleteCache(name) {
		const cache = this.caches.get(name);
		if (!cache) return false;
		cache.destroy();
		return this.caches.delete(name);
	}

	purgeAll() {
		let total = 0;
		for (const cache of this.caches.values()) {
			total += cache.purgeExpired('MANUAL_PURGE');
		}
		return total;
	}

	clearAllCaches() {
		let total = 0;
		for (const cache of this.caches.values()) {
			total += cache.size;
			cache.clear();
		}

		log.success(`Cleared total ${total} items across all caches`);
	}

	destroyAll() {
		for (const cache of this.caches.values()) {
			cache.destroy();
		}
		this.caches.clear();
	}

	getStats() {
		const stats = {};
		for (const [name, cache] of this.caches.entries()) {
			stats[name] = {
				size: cache.size,
				maxSize: cache.maxSize || 'Unlimited',
				ttl: cache.ttl || 'No Expiration',
			};
		}

		return stats;
	}
}

export const GlobCache = new ManageCache();
