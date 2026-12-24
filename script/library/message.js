/**
 * Nino Project — v0.9.5-alpha
 * Author :: vlxyzo - shosuc3ll
 * License :: MIT
 * Repository :: https://github.com/vlxyzo/nino
 * Support :: https://saweria.co/vlxyzo
 */

import { postTgMulti } from './utils.js';

export const limits = Object.freeze({
	maxTextChars: 32_768,
	maxBlocks: 500,
	maxDepth: 16,
	maxMedia: 50,
	maxTableCols: 20,
	maxButtons: 8,
	maxCallbackBytes: 64,
	maxMapZoom: 24,
	maxMapDim: 10_000,
	maxMapRatio: 20,
	maxDraftTextChars: 4_096,
});

const media_id_re = /^[A-Za-z0-9_-]{1,64}$/;
const upload_uri_re = /^(?:https?:\/\/|attach:\/\/)/i;
const btn_styles = new Set(['danger', 'success', 'primary', 'link']);

const btn_actions = Object.freeze([
	'url',
	'callback_data',
	'web_app',
	'login_url',
	'switch_inline_query',
	'switch_inline_query_current_chat',
	'switch_inline_query_chosen_chat',
	'copy_text',
	'disabled',
]);

const list_types = new Set(['a', 'A', 'i', 'I', '1']);
const h_aligns = new Set(['left', 'center', 'right']);
const v_aligns = new Set(['top', 'middle', 'bottom']);
const btn_aligns = new Set(['left', 'center', 'right']);
const media_block_types = new Set([
	'animation',
	'audio',
	'document',
	'photo',
	'video',
	'voice_note',
]);

const block_types = new Set([
	'paragraph',
	'heading',
	'pre',
	'footer',
	'divider',
	'mathematical_expression',
	'anchor',
	'list',
	'blockquote',
	'expandable_blockquote',
	'pullquote',
	'collage',
	'slideshow',
	'table',
	'details',
	'map',
	'buttons',
	'thinking',
	...media_block_types,
]);

const alert_icons = Object.freeze({
	info: 'ℹ️',
	success: '✅',
	warning: '⚠️',
	error: '❌',
	denied: '🚫',
	limit: '📉',
	premium: '💎',
	maintenance: '🛠️',
	afk: '🌙',
});

const send_rich_fields = Object.freeze([
	'business_connection_id',
	'direct_messages_topic_id',
	'ephemeral_message_parameters',
	'disable_notification',
	'protect_content',
	'allow_paid_broadcast',
	'message_effect_id',
	'suggested_post_parameters',
	'reply_parameters',
	'reply_markup',
]);

export class RichMessageError extends Error {
	constructor(code, message) {
		super(message);
		this.name = 'RichMessageError';
		this.code = code;
	}
}

const isPlainObj = value =>
	value !== null &&
	typeof value === 'object' &&
	!Array.isArray(value) &&
	(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const isBlock = value => isPlainObj(value) && block_types.has(value.type);

function charCount(text) {
	let count = 0;
	for (const _ of text) count++;
	return count;
}

function toUnix(input) {
	if (input instanceof Date) return Math.floor(input.getTime() / 1000);
	const num = Number(input);

	if (!Number.isFinite(num)) {
		throw new RichMessageError('INVALID_INPUT', 'Invalid unix timestamp');
	}
	return Math.trunc(num);
}

function hasOnlyButtonText(node) {
	if (typeof node === 'string') return true;
	if (Array.isArray(node)) return node.length > 0 && node.every(hasOnlyButtonText);
	if (!isPlainObj(node)) return false;
	if (node.type === 'custom_emoji') {
		return (
			typeof node.custom_emoji_id === 'string' && typeof node.alternative_text === 'string'
		);
	}

	if (node.type === 'date_time') return hasOnlyButtonText(node.text);
	return false;
}

function checkMapDims({ zoom, width, height }) {
	if (zoom !== undefined) {
		if (!Number.isInteger(zoom) || zoom < 0 || zoom > limits.maxMapZoom) {
			throw new RichMessageError(
				'INVALID_MAP',
				'Map zoom must be an integer between 0 and 24'
			);
		}
	}

	const hasW = width !== undefined;
	const hasH = height !== undefined;

	if (hasW && (!Number.isInteger(width) || width < 0 || width > limits.maxMapDim)) {
		throw new RichMessageError(
			'INVALID_MAP',
			'Map width must be an integer between 0 and 10000'
		);
	}

	if (hasH && (!Number.isInteger(height) || height < 0 || height > limits.maxMapDim)) {
		throw new RichMessageError(
			'INVALID_MAP',
			'Map height must be an integer between 0 and 10000'
		);
	}

	if (hasW && hasH) {
		if (width + height > limits.maxMapDim) {
			throw new RichMessageError('INVALID_MAP', 'Map width + height must not exceed 10000');
		}

		if (width > 0 && height > 0) {
			const ratio = Math.max(width / height, height / width);
			if (ratio > limits.maxMapRatio) {
				throw new RichMessageError('INVALID_MAP', 'Map aspect ratio must not exceed 20');
			}
		}
	}
}

function checkCallbackData(data) {
	if (typeof data !== 'string') {
		throw new RichMessageError('INVALID_BUTTON', 'callback_data must be a string');
	}

	const bytes = Buffer.byteLength(data, 'utf8');
	if (bytes < 1 || bytes > limits.maxCallbackBytes) {
		throw new RichMessageError('INVALID_BUTTON', 'callback_data must be 1–64 UTF-8 bytes');
	}
}

function normCaption(value) {
	if (value === null || value === undefined) return undefined;
	if (isPlainObj(value) && !('type' in value) && 'text' in value) {
		return value.credit != null
			? { text: value.text, credit: value.credit }
			: { text: value.text };
	}
	return { text: value };
}

function normBlockItem(item) {
	return isBlock(item) ? item : { type: 'paragraph', text: item };
}

function normBlocks(content) {
	if (content === null || content === undefined || content === false) return [];
	if (Array.isArray(content)) {
		return content.flatMap(item =>
			item == null || item === false ? [] : [normBlockItem(item)]
		);
	}
	return [normBlockItem(content)];
}

function buildMediaBlock(type, mediaInput, opts = {}, spoilerAllowed = false) {
	const { caption: rawCaption, has_spoiler, spoiler, ...mediaExtra } = opts;
	const isObj = isPlainObj(mediaInput);
	const nested = isObj
		? { ...mediaExtra, ...mediaInput, type: mediaInput.type ?? type }
		: { type, media: String(mediaInput ?? '').trim(), ...mediaExtra };

	if (!nested.media || typeof nested.media !== 'string') {
		throw new RichMessageError(
			'INVALID_MEDIA',
			`${type} block requires a media file_id, URL, or attach:// ref`
		);
	}

	delete nested.caption;
	delete nested.parse_mode;
	delete nested.caption_entities;

	if (spoilerAllowed && (has_spoiler || spoiler)) nested.has_spoiler = true;
	else if (!spoilerAllowed) delete nested.has_spoiler;

	const out = { type, [type]: nested };
	if (rawCaption != null) out.caption = normCaption(rawCaption);
	return out;
}

const toCellText = val => (typeof val === 'number' || typeof val === 'boolean' ? String(val) : val);

export const caption = (text, credit) => ({
	text,
	...(credit != null ? { credit } : {}),
});

export const attach = (name, source, { filename, mimeType } = {}) => {
	const clean = String(name ?? '').trim();
	if (!media_id_re.test(clean)) {
		throw new RichMessageError('INVALID_ATTACH', 'Attach name must match [A-Za-z0-9_-]{1,64}');
	}

	const isPath = typeof source === 'string';
	return {
		uri: `attach://${clean}`,
		file: {
			field: clean,
			...(isPath ? { path: source } : { buffer: source }),
			...(filename ? { filename } : {}),
			...(mimeType ? { mimeType } : {}),
		},
	};
};

export const mediaRef = (id, media) => {
	const clean = String(id ?? '').trim();
	if (!media_id_re.test(clean)) {
		throw new RichMessageError('INVALID_MEDIA', 'Media id must match [A-Za-z0-9_-]{1,64}');
	}

	if (!isPlainObj(media) || !media.type || !media.media) {
		throw new RichMessageError('INVALID_MEDIA', 'Media item must be a valid InputMedia object');
	}

	return { id: clean, media };
};

export const rt = Object.freeze({
	bold: text => ({ type: 'bold', text }),
	italic: text => ({ type: 'italic', text }),
	underline: text => ({ type: 'underline', text }),
	strike: text => ({ type: 'strikethrough', text }),
	spoiler: text => ({ type: 'spoiler', text }),
	marked: text => ({ type: 'marked', text }),
	sub: text => ({ type: 'subscript', text }),
	sup: text => ({ type: 'superscript', text }),
	code: text => ({ type: 'code', text: String(text) }),
	math: expression => ({ type: 'mathematical_expression', expression: String(expression) }),
	emoji: (custom_emoji_id, alternative_text) => ({
		type: 'custom_emoji',
		custom_emoji_id: String(custom_emoji_id),
		alternative_text: String(alternative_text),
	}),

	time: (unixTime, text, date_time_format = 'wDT') => ({
		type: 'date_time',
		text,
		unix_time: toUnix(unixTime),
		date_time_format: String(date_time_format),
	}),

	textMention: (text, user) => ({ type: 'text_mention', text, user }),
	url: (text, url) => ({ type: 'url', text, url: String(url) }),
	email: (email_address, text) => ({
		type: 'email_address',
		text: text ?? String(email_address),
		email_address: String(email_address),
	}),

	phone: (phone_number, text) => ({
		type: 'phone_number',
		text: text ?? String(phone_number),
		phone_number: String(phone_number),
	}),

	bankCard: (bank_card_number, text) => ({
		type: 'bank_card_number',
		text: text ?? String(bank_card_number),
		bank_card_number: String(bank_card_number),
	}),

	ton: (address, text) => ({
		type: 'ton_address',
		text: text ?? String(address),
		address: String(address),
	}),

	mention: (username, text) => ({
		type: 'mention',
		text: text ?? String(username),
		username: String(username),
	}),

	hashtag: (hashtag, text) => ({
		type: 'hashtag',
		text: text ?? String(hashtag),
		hashtag: String(hashtag),
	}),

	cashtag: (cashtag, text) => ({
		type: 'cashtag',
		text: text ?? String(cashtag),
		cashtag: String(cashtag),
	}),

	command: (bot_command, text) => ({
		type: 'bot_command',
		text: text ?? String(bot_command),
		bot_command: String(bot_command),
	}),

	button: richBtn => ({ type: 'button', button: btn.custom(richBtn) }),
	anchor: name => ({ type: 'anchor', name: String(name) }),
	anchorLink: (text, anchor_name = '') => ({
		type: 'anchor_link',
		text,
		anchor_name: String(anchor_name),
	}),

	ref: (name, text) => ({ type: 'reference', text, name: String(name) }),
	refLink: (text, reference_name) => ({
		type: 'reference_link',
		text,
		reference_name: String(reference_name),
	}),

	join: (...parts) => parts.flat().filter(part => part != null && part !== false),
});

export const btn = Object.freeze({
	custom(raw) {
		if (!isPlainObj(raw)) {
			throw new RichMessageError('INVALID_BUTTON', 'Button must be an object');
		}

		if (raw.text == null || !hasOnlyButtonText(raw.text)) {
			throw new RichMessageError(
				'INVALID_BUTTON',
				'Button text may only contain plain text, custom_emoji, or date_time entities'
			);
		}

		const actions = btn_actions.filter(key => raw[key] !== undefined);
		if (actions.length !== 1) {
			throw new RichMessageError(
				'INVALID_BUTTON',
				`Button requires exactly one action field (got ${actions.length})`
			);
		}

		const actionKey = actions[0];
		if (actionKey === 'callback_data') checkCallbackData(raw.callback_data);

		const out = { text: raw.text, [actionKey]: raw[actionKey] };
		if (raw.style !== undefined) {
			if (!btn_styles.has(raw.style)) {
				throw new RichMessageError('INVALID_BUTTON', `Invalid button style: ${raw.style}`);
			}

			if (raw.style === 'link' && actionKey !== 'callback_data') {
				throw new RichMessageError(
					'INVALID_BUTTON',
					'Button style "link" is only allowed with callback_data'
				);
			}
			out.style = raw.style;
		}
		return out;
	},

	url: (text, url, { style } = {}) => btn.custom({ text, url: String(url), style }),
	callback: (text, callback_data, { style } = {}) => btn.custom({ text, callback_data, style }),
	webApp: (text, webAppOrUrl, { style } = {}) =>
		btn.custom({
			text,
			web_app: typeof webAppOrUrl === 'string' ? { url: webAppOrUrl } : webAppOrUrl,
			style,
		}),

	loginUrl: (text, loginOrUrl, { style } = {}) =>
		btn.custom({
			text,
			login_url: typeof loginOrUrl === 'string' ? { url: loginOrUrl } : loginOrUrl,
			style,
		}),

	inline: (text, query = '', { style } = {}) =>
		btn.custom({ text, switch_inline_query: String(query), style }),
	inlineHere: (text, query = '', { style } = {}) =>
		btn.custom({ text, switch_inline_query_current_chat: String(query), style }),
	inlineChosen: (text, chosenChat, { style } = {}) =>
		btn.custom({ text, switch_inline_query_chosen_chat: chosenChat, style }),
	copy: (text, copyOrText, { style } = {}) =>
		btn.custom({
			text,
			copy_text: typeof copyOrText === 'string' ? { text: copyOrText } : copyOrText,
			style,
		}),

	disabled: (text, { style } = {}) => btn.custom({ text, disabled: {}, style }),
});

export const block = Object.freeze({
	paragraph: text => ({ type: 'paragraph', text }),

	heading(text, size = 2) {
		if (!Number.isInteger(size) || size < 1 || size > 6) {
			throw new RichMessageError('INVALID_HEADING', 'Heading size must be an integer 1–6');
		}
		return { type: 'heading', text, size };
	},

	pre: (text, language) => ({
		type: 'pre',
		text: typeof text === 'string' ? text : text,
		...(language ? { language: String(language) } : {}),
	}),

	footer: text => ({ type: 'footer', text }),
	divider: () => ({ type: 'divider' }),
	math: expression => ({ type: 'mathematical_expression', expression: String(expression) }),
	anchor: name => ({ type: 'anchor', name: String(name) }),

	listItem(content, { has_checkbox, is_checked, value, type } = {}) {
		const item = { blocks: normBlocks(content) };
		if (has_checkbox) item.has_checkbox = true;
		if (is_checked) item.is_checked = true;
		if (value !== undefined) {
			if (!Number.isInteger(value)) {
				throw new RichMessageError('INVALID_LIST', 'List item value must be an integer');
			}
			item.value = value;
		}

		if (type !== undefined) {
			if (!list_types.has(type)) {
				throw new RichMessageError('INVALID_LIST', `Invalid list item type: ${type}`);
			}
			item.type = type;
		}
		return item;
	},

	list(items) {
		if (!Array.isArray(items) || items.length === 0) {
			throw new RichMessageError('INVALID_LIST', 'List requires a non-empty items array');
		}

		const normalized = items.map(item =>
			isPlainObj(item) && Array.isArray(item.blocks) ? item : block.listItem(item)
		);
		return { type: 'list', items: normalized };
	},

	blockquote: (content, credit) => ({
		type: 'blockquote',
		blocks: normBlocks(content),
		...(credit != null ? { credit } : {}),
	}),

	expandableQuote: (content, credit) => ({
		type: 'expandable_blockquote',
		blocks: normBlocks(content),
		...(credit != null ? { credit } : {}),
	}),

	pullquote: (text, credit) => ({
		type: 'pullquote',
		text,
		...(credit != null ? { credit } : {}),
	}),

	collage: (blocks, rawCaption) => ({
		type: 'collage',
		blocks: normBlocks(blocks),
		...(rawCaption != null ? { caption: normCaption(rawCaption) } : {}),
	}),

	slideshow: (blocks, rawCaption) => ({
		type: 'slideshow',
		blocks: normBlocks(blocks),
		...(rawCaption != null ? { caption: normCaption(rawCaption) } : {}),
	}),

	cell(text, { is_header, colspan, rowspan, align = 'left', valign = 'middle' } = {}) {
		if (!h_aligns.has(align) || !v_aligns.has(valign)) {
			throw new RichMessageError('INVALID_TABLE', 'Invalid table cell align or valign');
		}

		const out = { align, valign };
		if (text !== undefined && text !== null) out.text = toCellText(text);
		if (is_header) out.is_header = true;
		if (colspan !== undefined && colspan > 1) out.colspan = Math.trunc(colspan);
		if (rowspan !== undefined && rowspan > 1) out.rowspan = Math.trunc(rowspan);
		return out;
	},

	table(rows, { is_bordered, is_striped, is_compact, caption: tableCaption } = {}) {
		if (!Array.isArray(rows) || rows.length === 0) {
			throw new RichMessageError('INVALID_TABLE', 'Table requires at least one row');
		}

		const cells = rows.map(row => {
			if (!Array.isArray(row)) {
				throw new RichMessageError('INVALID_TABLE', 'Each table row must be an array');
			}

			const built = row.map(entry =>
				isPlainObj(entry) && !entry.type && 'align' in entry && 'valign' in entry
					? entry
					: block.cell(entry)
			);

			const cols = built.reduce((sum, entry) => sum + (entry.colspan ?? 1), 0);
			if (cols > limits.maxTableCols) {
				throw new RichMessageError(
					'INVALID_TABLE',
					`Table exceeds max ${limits.maxTableCols} columns`
				);
			}
			return built;
		});

		const out = { type: 'table', cells };
		if (is_bordered) out.is_bordered = true;
		if (is_striped) out.is_striped = true;
		if (is_compact) out.is_compact = true;
		if (tableCaption != null) out.caption = tableCaption;
		return out;
	},

	details(summary, content, isOpen = false) {
		const out = { type: 'details', summary, blocks: normBlocks(content) };
		if (isOpen) out.is_open = true;
		return out;
	},

	map(latitude, longitude, { zoom, width, height, caption: mapCaption } = {}) {
		if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
			throw new RichMessageError('INVALID_MAP', 'Map latitude and longitude must be finite');
		}

		checkMapDims({ zoom, width, height });

		const out = { type: 'map', location: { latitude, longitude } };
		if (zoom !== undefined) out.zoom = zoom;
		if (width !== undefined) out.width = width;
		if (height !== undefined) out.height = height;
		if (mapCaption != null) out.caption = normCaption(mapCaption);
		return out;
	},

	buttons(buttons, align) {
		if (!Array.isArray(buttons) || buttons.length < 1 || buttons.length > limits.maxButtons) {
			throw new RichMessageError(
				'INVALID_BUTTON',
				`Buttons block requires 1–${limits.maxButtons} buttons`
			);
		}

		const out = { type: 'buttons', buttons: buttons.map(btn.custom) };
		if (align !== undefined) {
			if (!btn_aligns.has(align)) {
				throw new RichMessageError('INVALID_BUTTON', `Invalid button row align: ${align}`);
			}
			out.align = align;
		}
		return out;
	},

	animation: (media, opts) => buildMediaBlock('animation', media, opts, true),
	audio: (media, opts) => buildMediaBlock('audio', media, opts, false),
	document: (media, opts) => buildMediaBlock('document', media, opts, false),
	photo: (media, opts) => buildMediaBlock('photo', media, opts, true),
	video: (media, opts) => buildMediaBlock('video', media, opts, true),
	voiceNote: (media, opts) => buildMediaBlock('voice_note', media, opts, false),
	thinking: text => ({ type: 'thinking', text }),
});

export function richMessage(blocks, { is_rtl, skip_entity_detection } = {}) {
	const cleaned = normBlocks(blocks);
	const out = { blocks: cleaned };
	if (is_rtl) out.is_rtl = true;
	if (skip_entity_detection) out.skip_entity_detection = true;
	return out;
}

function buildMarkupRich(field, content, { media, is_rtl, skip_entity_detection } = {}) {
	const out = { [field]: String(content ?? '') };
	if (Array.isArray(media) && media.length > 0) out.media = media;
	if (is_rtl) out.is_rtl = true;
	if (skip_entity_detection) out.skip_entity_detection = true;
	return out;
}

export const richHtml = (html, opts) => buildMarkupRich('html', html, opts);
export const richMarkdown = (markdown, opts) => buildMarkupRich('markdown', markdown, opts);
export const inlineRich = rich => ({ rich_message: toInputRich(rich) });

function toInputRich(input) {
	if (Array.isArray(input)) return richMessage(input);
	if (isPlainObj(input)) return input;
	throw new RichMessageError(
		'INVALID_INPUT',
		'Rich message must be an InputRichMessage object or an array of blocks'
	);
}

export function validateRich(rich, { allowThinking = false, noUploads = false } = {}) {
	if (!isPlainObj(rich)) {
		throw new RichMessageError('INVALID_INPUT', 'InputRichMessage must be an object');
	}

	const modes = ['blocks', 'html', 'markdown'].filter(key => rich[key] !== undefined);
	if (modes.length !== 1) {
		throw new RichMessageError(
			'INVALID_INPUT',
			'InputRichMessage requires exactly one of blocks, html, or markdown'
		);
	}

	const mode = modes[0];
	if (mode === 'html' || mode === 'markdown') {
		if (typeof rich[mode] !== 'string' || !rich[mode].trim()) {
			throw new RichMessageError(
				'INVALID_INPUT',
				`${mode} content must be a non-empty string`
			);
		}

		if (charCount(rich[mode]) > limits.maxTextChars) {
			throw new RichMessageError(
				'LIMIT_EXCEEDED',
				`Rich message exceeds ${limits.maxTextChars} characters`
			);
		}

		if (rich.media !== undefined) {
			if (!Array.isArray(rich.media) || rich.media.length > limits.maxMedia) {
				throw new RichMessageError(
					'LIMIT_EXCEEDED',
					`Rich message media exceeds ${limits.maxMedia} items`
				);
			}

			const ids = new Set();
			for (const entry of rich.media) {
				if (!isPlainObj(entry) || !media_id_re.test(String(entry.id ?? ''))) {
					throw new RichMessageError('INVALID_MEDIA', 'Invalid InputRichMessageMedia.id');
				}

				if (ids.has(entry.id)) {
					throw new RichMessageError('INVALID_MEDIA', `Duplicate media id: ${entry.id}`);
				}

				ids.add(entry.id);
				const mediaVal = entry.media?.media;
				if (noUploads && typeof mediaVal === 'string' && upload_uri_re.test(mediaVal)) {
					throw new RichMessageError(
						'UPLOAD_NOT_ALLOWED',
						'Direct uploads and URL uploads are not allowed in this context'
					);
				}
			}
		}
		return rich;
	}

	if (!Array.isArray(rich.blocks) || rich.blocks.length === 0) {
		throw new RichMessageError('INVALID_INPUT', 'blocks must be a non-empty array');
	}

	let blockCount = 0;
	let textChars = 0;
	let mediaCount = 0;

	const bumpBlocks = () => {
		blockCount++;
		if (blockCount > limits.maxBlocks) {
			throw new RichMessageError(
				'LIMIT_EXCEEDED',
				`Rich message exceeds ${limits.maxBlocks} blocks`
			);
		}
	};

	const checkDepth = depth => {
		if (depth > limits.maxDepth) {
			throw new RichMessageError(
				'LIMIT_EXCEEDED',
				`Rich message exceeds max nesting depth of ${limits.maxDepth}`
			);
		}
	};

	const addChars = str => {
		textChars += charCount(str);
		if (textChars > limits.maxTextChars) {
			throw new RichMessageError(
				'LIMIT_EXCEEDED',
				`Rich message exceeds ${limits.maxTextChars} characters`
			);
		}
	};

	const walkText = (node, depth) => {
		if (node === null || node === undefined) return;
		if (typeof node === 'string') {
			addChars(node);
			return;
		}

		if (Array.isArray(node)) {
			for (const part of node) walkText(part, depth);
			return;
		}

		if (!isPlainObj(node) || typeof node.type !== 'string') {
			throw new RichMessageError('INVALID_INPUT', 'Invalid RichText node');
		}

		checkDepth(depth);

		if (node.type === 'custom_emoji') {
			addChars(String(node.alternative_text ?? ''));
		} else if (node.type === 'mathematical_expression') {
			addChars(String(node.expression ?? ''));
		} else if (node.type === 'button') {
			walkText(node.button?.text, depth + 1);
		} else if (node.text !== undefined) {
			walkText(node.text, depth + 1);
		}
	};

	const walkBlock = (b, depth) => {
		if (!isBlock(b)) {
			throw new RichMessageError('INVALID_INPUT', `Unknown rich block type: ${b?.type}`);
		}
		checkDepth(depth);
		bumpBlocks();

		if (b.type === 'thinking' && !allowThinking) {
			throw new RichMessageError(
				'DRAFT_ONLY_BLOCK',
				'thinking block is only valid in sendRichMessageDraft'
			);
		}

		if (b.type === 'expandable_blockquote' && 'text' in b && !Array.isArray(b.blocks)) {
			throw new RichMessageError(
				'INVALID_INPUT',
				'expandable_blockquote requires blocks[] in Bot API 10.5'
			);
		}

		if (b.type === 'mathematical_expression') {
			addChars(String(b.expression ?? ''));
		} else if (b.type === 'list') {
			if (!Array.isArray(b.items) || b.items.length === 0) {
				throw new RichMessageError('INVALID_LIST', 'List block requires items[]');
			}

			for (const item of b.items) {
				bumpBlocks();
				for (const nested of item.blocks ?? []) walkBlock(nested, depth + 1);
			}
		} else if (
			b.type === 'blockquote' ||
			b.type === 'expandable_blockquote' ||
			b.type === 'collage' ||
			b.type === 'slideshow' ||
			b.type === 'details'
		) {
			if (b.type === 'details') walkText(b.summary, depth + 1);
			for (const nested of b.blocks ?? []) walkBlock(nested, depth + 1);
			if (b.credit !== undefined) walkText(b.credit, depth + 1);
			if (b.caption !== undefined) {
				walkText(b.caption.text, depth + 1);
				walkText(b.caption.credit, depth + 1);
			}
		} else if (b.type === 'table') {
			if (!Array.isArray(b.cells) || b.cells.length === 0) {
				throw new RichMessageError('INVALID_TABLE', 'Table block requires cells[][]');
			}

			for (const row of b.cells) {
				bumpBlocks();
				const cols = row.reduce((sum, entry) => sum + (entry.colspan ?? 1), 0);
				if (cols > limits.maxTableCols) {
					throw new RichMessageError(
						'INVALID_TABLE',
						`Table exceeds max ${limits.maxTableCols} columns`
					);
				}

				for (const entry of row) {
					if (!h_aligns.has(entry.align) || !v_aligns.has(entry.valign)) {
						throw new RichMessageError(
							'INVALID_TABLE',
							'Every table cell requires valid align and valign'
						);
					}
					if (entry.text !== undefined) walkText(entry.text, depth + 1);
				}
			}
			if (b.caption !== undefined) walkText(b.caption, depth + 1);
		} else if (b.type === 'buttons') {
			if (
				!Array.isArray(b.buttons) ||
				b.buttons.length < 1 ||
				b.buttons.length > limits.maxButtons
			) {
				throw new RichMessageError(
					'INVALID_BUTTON',
					`Buttons block requires 1–${limits.maxButtons} buttons`
				);
			}

			for (const entry of b.buttons) {
				btn.custom(entry);
				walkText(entry.text, depth + 1);
			}
		} else if (b.type === 'map') {
			checkMapDims(b);
			if (b.caption !== undefined) {
				walkText(b.caption.text, depth + 1);
				walkText(b.caption.credit, depth + 1);
			}
		} else if (media_block_types.has(b.type)) {
			mediaCount++;
			if (mediaCount > limits.maxMedia) {
				throw new RichMessageError(
					'LIMIT_EXCEEDED',
					`Rich message exceeds ${limits.maxMedia} media attachments`
				);
			}

			const mediaVal = b[b.type]?.media;
			if (noUploads && typeof mediaVal === 'string' && upload_uri_re.test(mediaVal)) {
				throw new RichMessageError(
					'UPLOAD_NOT_ALLOWED',
					'Direct uploads and URL uploads are not allowed in this context'
				);
			}

			if (b.caption !== undefined) {
				walkText(b.caption.text, depth + 1);
				walkText(b.caption.credit, depth + 1);
			}
		} else if (b.text !== undefined) {
			walkText(b.text, depth + 1);
			if (b.credit !== undefined) walkText(b.credit, depth + 1);
		}
	};

	for (const top of rich.blocks) walkBlock(top, 1);
	return rich;
}

function buildMediaFromSpec(spec) {
	if (isBlock(spec)) return spec;
	const { kind = 'photo', media, ...opts } = spec;
	const builder = media_block_types.has(kind)
		? block[kind === 'voice_note' ? 'voiceNote' : kind]
		: null;
	if (!builder) throw new RichMessageError('INVALID_MEDIA', `Unknown media kind: ${kind}`);
	return builder(media, opts);
}

function buildKvRows(rows, headers) {
	const out = [];
	if (Array.isArray(headers) && headers.length === 2) {
		out.push([
			block.cell(headers[0], { is_header: true, align: 'left' }),
			block.cell(headers[1], { is_header: true, align: 'left' }),
		]);
	}

	for (const row of rows ?? []) {
		if (!row || row[1] === undefined || row[1] === null) continue;
		out.push([
			block.cell(rt.bold(toCellText(row[0])), { align: 'left', valign: 'top' }),
			block.cell(toCellText(row[1]), { align: 'left', valign: 'top' }),
		]);
	}
	return out;
}

export const tpl = Object.freeze({
	card({
		title,
		subtitle,
		media,
		body,
		fields,
		blocks: extraBlocks,
		details,
		buttons,
		align,
		footer,
		size = 2,
		dividerAfterTitle = false,
		is_rtl,
		skip_entity_detection,
	}) {
		const out = [];
		if (media) out.push(buildMediaFromSpec(media));
		if (title != null) out.push(block.heading(title, size));
		if (subtitle != null) out.push(block.paragraph(rt.italic(subtitle)));
		if (title != null && dividerAfterTitle) out.push(block.divider());
		if (body != null) out.push(...normBlocks(body));
		if (Array.isArray(fields) && fields.length > 0) {
			const rows = buildKvRows(fields);
			if (rows.length > 0) out.push(block.table(rows, { is_compact: true }));
		}

		if (extraBlocks != null) out.push(...normBlocks(extraBlocks));
		if (details) {
			out.push(
				block.details(details.summary, details.blocks ?? details.body, details.is_open)
			);
		}

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons, align));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out, { is_rtl, skip_entity_detection });
	},

	alert(
		kind,
		title,
		body,
		{ details, buttons, align, footer, credit, skip_entity_detection } = {}
	) {
		const icon = alert_icons[kind] ?? alert_icons.info;
		const quoteBlocks = [];
		if (title != null) quoteBlocks.push(block.paragraph(rt.bold(rt.join(`${icon} `, title))));
		if (body != null) quoteBlocks.push(...normBlocks(body));
		const out = [block.blockquote(quoteBlocks, credit)];
		if (details) {
			out.push(
				block.details(details.summary, details.blocks ?? details.body, details.is_open)
			);
		}

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons, align));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out, { skip_entity_detection });
	},

	kvTable(
		rows,
		{
			title,
			headers,
			caption: tableCaption,
			is_bordered,
			is_striped,
			is_compact = true,
			buttons,
			footer,
		} = {}
	) {
		const built = buildKvRows(rows, headers);
		const out = [];
		if (title != null) out.push(block.heading(title, 3));
		if (built.length > 0) {
			out.push(
				block.table(built, { is_bordered, is_striped, is_compact, caption: tableCaption })
			);
		}
		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	menu({
		title,
		intro,
		sections = [],
		collapsible = false,
		showToc = sections.length > 1,
		buttons,
		footer,
	}) {
		const out = [];
		if (title != null) out.push(block.heading(title, 2));
		if (intro != null) out.push(...normBlocks(intro));

		const indexed = sections.map((sec, i) => ({
			...sec,
			id: sec.id || `sec-${i + 1}`,
		}));

		if (showToc && indexed.length > 0) {
			const links = [];
			indexed.forEach((sec, i) => {
				if (i > 0) links.push('  ·  ');
				links.push(rt.anchorLink(sec.title, sec.id));
			});
			out.push(block.paragraph(links));
			out.push(block.divider());
		}

		for (const sec of indexed) {
			out.push(block.anchor(sec.id));
			const items = (sec.items ?? []).map(entry => {
				if (typeof entry === 'string') return block.listItem(rt.command(entry));
				const line = entry.desc
					? rt.join(rt.command(entry.cmd), ' — ', entry.desc)
					: rt.command(entry.cmd);
				return block.listItem(line);
			});

			const bodyBlocks = items.length > 0 ? [block.list(items)] : [];
			if (collapsible) {
				out.push(block.details(sec.title, bodyBlocks, Boolean(sec.is_open)));
			} else {
				out.push(block.heading(sec.title, 3), ...bodyBlocks);
			}
		}

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	listCard({
		title,
		items = [],
		ordered = false,
		itemType = '1',
		checkboxes = false,
		emptyText = 'No items.',
		buttons,
		footer,
	}) {
		const out = [];
		if (title != null) out.push(block.heading(title, 2));
		if (items.length === 0) {
			out.push(block.paragraph(rt.italic(emptyText)));
		} else {
			out.push(
				block.list(
					items.map((item, idx) => {
						const isObj = isPlainObj(item) && ('content' in item || 'checked' in item);
						const content = isObj ? item.content : item;
						return block.listItem(content, {
							...(ordered ? { type: itemType, value: idx + 1 } : {}),
							...(checkboxes
								? { has_checkbox: true, is_checked: Boolean(isObj && item.checked) }
								: {}),
						});
					})
				)
			);
		}

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	codeBlock({ title, code, language, note, copyLabel, buttons = [], footer }) {
		const codeStr = typeof code === 'string' ? code : JSON.stringify(code, null, 2);
		const out = [];
		if (title != null) out.push(block.heading(title, 3));
		out.push(block.pre(codeStr, language));
		if (note != null) out.push(block.paragraph(note));
		const rowBtns = copyLabel
			? [btn.copy(copyLabel, codeStr, { style: 'primary' }), ...buttons]
			: buttons;
		if (rowBtns.length > 0) out.push(block.buttons(rowBtns));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out, { skip_entity_detection: true });
	},

	jsonCard(data, { title = 'JSON', note, copyLabel, buttons, footer } = {}) {
		return tpl.codeBlock({
			title,
			code: JSON.stringify(data, null, 2),
			language: 'json',
			note,
			copyLabel,
			buttons,
			footer,
		});
	},

	mediaCard({
		kind = 'photo',
		media,
		title,
		caption: cap,
		credit,
		spoiler,
		fields,
		buttons,
		footer,
	}) {
		const out = [];
		const mediaCaption = cap != null ? caption(cap, credit) : undefined;
		out.push(buildMediaFromSpec({ kind, media, caption: mediaCaption, has_spoiler: spoiler }));
		if (title != null) out.push(block.heading(title, 3));
		if (Array.isArray(fields) && fields.length > 0) {
			const rows = buildKvRows(fields);
			if (rows.length > 0) out.push(block.table(rows, { is_compact: true }));
		}

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	gallery({ kind = 'collage', items = [], title, caption: cap, credit, buttons, footer }) {
		const builder = kind === 'slideshow' ? block.slideshow : block.collage;
		const out = [];
		if (title != null) out.push(block.heading(title, 3));
		const mediaCaption = cap != null ? caption(cap, credit) : undefined;
		out.push(builder(items.map(buildMediaFromSpec), mediaCaption));
		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	profile({ photo, title, subtitle, badge, fields = [], details, buttons, footer }) {
		const out = [];
		if (photo)
			out.push(
				buildMediaFromSpec({
					kind: 'photo',
					...(isPlainObj(photo) ? photo : { media: photo }),
				})
			);

		if (title != null) out.push(block.heading(title, 2));
		if (subtitle != null) out.push(block.paragraph(subtitle));
		if (badge != null) out.push(block.pullquote(badge));
		const rows = buildKvRows(fields);
		if (rows.length > 0) out.push(block.table(rows, { is_compact: true, is_striped: true }));
		if (details) {
			out.push(
				block.details(details.summary, details.blocks ?? details.body, details.is_open)
			);
		}

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	confirm({
		title = 'Are you sure?',
		body,
		confirmData,
		cancelData,
		confirmText = 'Confirm',
		cancelText = 'Cancel',
		danger = false,
		align = 'left',
		footer,
	}) {
		const out = [block.heading(title, 3)];
		if (body != null) out.push(...normBlocks(body));
		out.push(
			block.buttons(
				[
					btn.callback(confirmText, confirmData, {
						style: danger ? 'danger' : 'primary',
					}),
					btn.callback(cancelText, cancelData, { style: 'link' }),
				],
				align
			)
		);

		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	pager({
		page = 1,
		totalPages = 1,
		prefix = 'page',
		prevLabel = '‹ Prev',
		nextLabel = 'Next ›',
		formatData = target => `${prefix}:${target}`,
		extraButtons = [],
		align = 'center',
	}) {
		const safeTotal = Math.max(1, Math.trunc(totalPages));
		const safePage = Math.min(safeTotal, Math.max(1, Math.trunc(page)));
		const row = [];
		if (safePage > 1) row.push(btn.callback(prevLabel, formatData(safePage - 1)));
		row.push(btn.disabled(`${safePage}/${safeTotal}`));
		if (safePage < safeTotal) row.push(btn.callback(nextLabel, formatData(safePage + 1)));
		row.push(...extraButtons);
		return block.buttons(row, align);
	},

	faq(items = [], { title = 'FAQ', openFirst = false, buttons, footer } = {}) {
		const out = [];
		if (title != null) out.push(block.heading(title, 2));
		items.forEach((item, idx) => {
			out.push(block.details(item.q, item.a, openFirst && idx === 0));
		});

		if (Array.isArray(buttons) && buttons.length > 0) out.push(block.buttons(buttons));
		if (footer != null) out.push(block.footer(footer));
		return richMessage(out);
	},

	thinking(text = 'Thinking...', { emojiId, alt = '⏳' } = {}) {
		const content = emojiId ? rt.join(rt.emoji(emojiId, alt), ' ', text) : text;
		return richMessage([block.thinking(content)]);
	},
});

function resolveChatTarget(target, opts) {
	const isCtx = isPlainObj(target) && target.chat?.id != null;
	const chat_id = opts.chat_id ?? (isCtx ? target.chat.id : target);
	let message_thread_id = opts.message_thread_id;
	if (
		message_thread_id === undefined &&
		isCtx &&
		target.message?.is_topic_message &&
		target.message?.message_thread_id != null
	) {
		message_thread_id = target.message.message_thread_id;
	}
	return { chat_id, message_thread_id };
}

function resolveEditTarget(target, opts) {
	const inline_message_id =
		opts.inline_message_id ??
		(isPlainObj(target)
			? (target.inline_message_id ?? target.callbackQuery?.inline_message_id)
			: undefined);
	if (inline_message_id != null) return { inline_message_id };

	const chat_id =
		opts.chat_id ?? (isPlainObj(target) ? (target.chat_id ?? target.chat?.id) : undefined);
	const message_id =
		opts.message_id ??
		(isPlainObj(target)
			? (target.message_id ??
				target.callbackQuery?.message?.message_id ??
				target.message?.message_id)
			: undefined);

	if (chat_id == null || message_id == null) {
		throw new RichMessageError(
			'INVALID_TARGET',
			'editRich requires inline_message_id or both chat_id and message_id'
		);
	}
	return { chat_id, message_id };
}

function resolveDraftTarget(target, draftId) {
	const rawChat = isPlainObj(target) ? target.chat?.id : target;
	const chatNum =
		typeof rawChat === 'string' && /^\d+$/.test(rawChat.trim())
			? Number(rawChat.trim())
			: rawChat;
	if (!Number.isSafeInteger(chatNum) || chatNum <= 0) {
		throw new RichMessageError(
			'INVALID_TARGET',
			'Draft methods only support positive integer private chat_id'
		);
	}

	if (!Number.isSafeInteger(draftId) || draftId === 0) {
		throw new RichMessageError('INVALID_DRAFT', 'draft_id must be a non-zero safe integer');
	}
	return chatNum;
}

export function sendRich(target, input, opts = {}) {
	const rich = toInputRich(input);
	const files = Array.isArray(opts.files) ? opts.files : [];
	if (opts.validate !== false) validateRich(rich, { allowThinking: false });

	const { chat_id, message_thread_id } = resolveChatTarget(target, opts);
	const isEphemeralCb = Boolean(opts.ephemeral_message_parameters?.callback_query_id);
	if (chat_id == null && !isEphemeralCb) {
		throw new RichMessageError(
			'INVALID_TARGET',
			'chat_id or ephemeral callback_query_id is required'
		);
	}

	const fields = { rich_message: rich };
	if (chat_id != null) fields.chat_id = chat_id;
	if (message_thread_id != null) fields.message_thread_id = message_thread_id;

	for (const key of send_rich_fields) {
		if (opts[key] !== undefined) fields[key] = opts[key];
	}

	if (fields.reply_parameters === undefined && opts.replyTo != null) {
		fields.reply_parameters = { message_id: opts.replyTo };
	}

	return postTgMulti({
		token: opts.token,
		method: 'sendRichMessage',
		fields,
		files,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
	});
}

export function editRich(target, input, opts = {}) {
	const rich = toInputRich(input);
	const files = Array.isArray(opts.files) ? opts.files : [];
	const resolved = resolveEditTarget(target, opts);
	const isInline = resolved.inline_message_id != null;

	if (isInline && files.length > 0) {
		throw new RichMessageError(
			'UPLOAD_NOT_ALLOWED',
			'Direct file uploads are not supported when editing an inline message'
		);
	}

	if (opts.validate !== false) {
		validateRich(rich, { allowThinking: false, noUploads: isInline });
	}

	const fields = { rich_message: rich, ...resolved };
	if (opts.business_connection_id !== undefined) {
		fields.business_connection_id = opts.business_connection_id;
	}

	if (opts.reply_markup !== undefined) fields.reply_markup = opts.reply_markup;

	return postTgMulti({
		token: opts.token,
		method: 'editMessageText',
		fields,
		files,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
	});
}

export function sendRichDraft(target, draftId, input, opts = {}) {
	if (Array.isArray(opts.files) && opts.files.length > 0) {
		throw new RichMessageError(
			'UPLOAD_NOT_ALLOWED',
			'Direct file uploads are not supported in sendRichMessageDraft'
		);
	}

	const chat_id = resolveDraftTarget(target, draftId);
	const rich = toInputRich(input);
	if (opts.validate !== false) validateRich(rich, { allowThinking: true, noUploads: true });

	const fields = { chat_id, draft_id: draftId, rich_message: rich };
	if (opts.message_thread_id !== undefined) fields.message_thread_id = opts.message_thread_id;
	if (opts.can_stop !== undefined) fields.can_stop = opts.can_stop;
	if (opts.keep_on_stop !== undefined) fields.keep_on_stop = opts.keep_on_stop;

	return postTgMulti({
		token: opts.token,
		method: 'sendRichMessageDraft',
		fields,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
	});
}

export function sendTextDraft(target, draftId, text = '', opts = {}) {
	const chat_id = resolveDraftTarget(target, draftId);
	const body = String(text ?? '');
	if (charCount(body) > limits.maxDraftTextChars) {
		throw new RichMessageError(
			'LIMIT_EXCEEDED',
			`Draft text exceeds ${limits.maxDraftTextChars} characters`
		);
	}

	const fields = { chat_id, draft_id: draftId, text: body };
	if (opts.message_thread_id !== undefined) fields.message_thread_id = opts.message_thread_id;
	if (opts.parse_mode !== undefined) fields.parse_mode = opts.parse_mode;
	if (opts.entities !== undefined) fields.entities = opts.entities;
	if (opts.can_stop !== undefined) fields.can_stop = opts.can_stop;
	if (opts.keep_on_stop !== undefined) fields.keep_on_stop = opts.keep_on_stop;

	return postTgMulti({
		token: opts.token,
		method: 'sendMessageDraft',
		fields,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
	});
}
