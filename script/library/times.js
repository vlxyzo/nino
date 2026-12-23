/**
 * Nino Project — v0.9.5-alpha
 * Author      ::     vlxyzo - shosuc3ll
 * License     ::     MIT
 * Repository  ::     https://github.com/vlxyzo/nino
 * Support     ::     https://saweria.co/vlxyzo
 */

const resolveTimeZone = () => {
	const candidate = process.env.TIMEZONE || 'Asia/Jakarta';
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: candidate });
		return candidate;
	} catch {
		return 'Asia/Jakarta';
	}
};

export class TimeUtil {
	static timeZone = resolveTimeZone();

	static timeFormatter = new Intl.DateTimeFormat('en-US', {
		timeZone: this.timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	});

	static dateFormatter = new Intl.DateTimeFormat('en-US', {
		timeZone: this.timeZone,
		weekday: 'long',
		day: '2-digit',
		month: 'long',
		year: 'numeric',
	});

	static dateKeyFormatter = new Intl.DateTimeFormat('en-CA', {
		timeZone: this.timeZone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	});

	static hourFormatter = new Intl.DateTimeFormat('en-US', {
		timeZone: this.timeZone,
		hour: 'numeric',
		hourCycle: 'h23',
	});

	static #parseDate(date) {
		if (date == null || typeof date === 'boolean') return new Date();
		const parsed = date instanceof Date ? date : new Date(date);
		return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
	}

	static #decomposeMs(ms) {
		const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
		return {
			d: Math.floor(totalSeconds / 86400),
			h: Math.floor(totalSeconds / 3600) % 24,
			m: Math.floor(totalSeconds / 60) % 60,
			s: totalSeconds % 60,
		};
	}

	static getDateKey(date = new Date()) {
		return this.dateKeyFormatter.format(this.#parseDate(date));
	}

	static formatDate(date = new Date()) {
		return this.dateFormatter.format(this.#parseDate(date));
	}

	static formatTime(format = 'HH:mm', date = new Date()) {
		const pattern = String(format ?? 'HH:mm');
		const parts = this.timeFormatter.formatToParts(this.#parseDate(date));
		const partMap = {};

		for (const part of parts) {
			if (part.type !== 'literal') {
				partMap[part.type] = part.value;
			}
		}

		const hour24 = partMap.hour || '00';
		const hourNum = parseInt(hour24, 10);
		return pattern.replace(/YYYY|MM|DD|HH|hh|mm|ss|(?<![A-Za-z])A(?![A-Za-z])/g, token => {
			switch (token) {
				case 'YYYY':
					return partMap.year || '0000';
				case 'MM':
					return partMap.month || '00';
				case 'DD':
					return partMap.day || '00';
				case 'HH':
					return hour24;
				case 'hh':
					return String(hourNum % 12 || 12).padStart(2, '0');
				case 'mm':
					return partMap.minute || '00';
				case 'ss':
					return partMap.second || '00';
				case 'A':
					return hourNum >= 12 ? 'PM' : 'AM';
				default:
					return token;
			}
		});
	}

	static parseDuration(input, fallbackMs = 0) {
		if (input === undefined || input === null || input === '') return fallbackMs;

		if (typeof input === 'number') {
			return Number.isFinite(input) && input >= 0 ? Math.round(input) : fallbackMs;
		}

		const str = String(input).trim().toLowerCase();
		if (!str) return fallbackMs;

		if (/^\d+(?:\.\d+)?$/.test(str)) {
			const num = Number(str);
			return Number.isFinite(num) ? Math.round(num) : fallbackMs;
		}

		const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/g;
		const remainder = str.replace(tokenRe, '').trim();
		if (remainder.length > 0) return fallbackMs;

		let total = 0;
		for (const [, rawVal, unit] of str.matchAll(tokenRe)) {
			const val = Number(rawVal);
			if (!Number.isFinite(val)) return fallbackMs;
			switch (unit) {
				case 'ms':
					total += val;
					break;
				case 's':
					total += val * 1000;
					break;
				case 'm':
					total += val * 60_000;
					break;
				case 'h':
					total += val * 3_600_000;
					break;
				case 'd':
					total += val * 86_400_000;
					break;
			}
		}

		return Math.round(total);
	}

	static mediaClock(seconds) {
		if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
		const total = Math.floor(seconds);
		const h = Math.floor(total / 3600);
		const m = Math.floor((total % 3600) / 60);
		const s = total % 60;
		const pad = n => String(n).padStart(2, '0');
		return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
	}

	static shortClock(ms) {
		if (!Number.isFinite(ms) || ms <= 0) return '1s';

		const { d, h, m, s } = this.#decomposeMs(ms);
		return (
			[d > 0 ? `${d}d` : '', h > 0 ? `${h}h` : '', m > 0 ? `${m}m` : '', s > 0 ? `${s}s` : '']
				.filter(Boolean)
				.join(' ') || '1s'
		);
	}

	static clockString(ms) {
		if (!Number.isFinite(ms) || ms <= 0) return '1 second';

		const { d, h, m, s } = this.#decomposeMs(ms);
		const formatUnit = (val, unit) => (val > 0 ? `${val} ${unit}${val > 1 ? 's' : ''}` : '');

		return (
			[
				formatUnit(d, 'day'),
				formatUnit(h, 'hour'),
				formatUnit(m, 'minute'),
				formatUnit(s, 'second'),
			]
				.filter(Boolean)
				.join(' ') || '1 second'
		);
	}

	static msUntilMidnight(date = new Date()) {
		const parsed = this.#parseDate(date);
		const parts = this.timeFormatter.formatToParts(parsed);
		const map = {};
		for (const p of parts) {
			if (p.type !== 'literal') map[p.type] = Number(p.value);
		}
		const passedMs =
			((map.hour * 60 + map.minute) * 60 + map.second) * 1000 + parsed.getMilliseconds();
		return Math.max(0, 86_400_000 - passedMs);
	}

	static getGreeting(date = new Date()) {
		const hour = parseInt(this.hourFormatter.format(this.#parseDate(date)), 10);

		if (hour >= 4 && hour < 12) return 'Good morning 🌅';
		if (hour >= 12 && hour < 17) return 'Good afternoon ☀️';
		if (hour >= 17 && hour < 21) return 'Good evening 🌙';
		return 'Good night 🌃';
	}
}
