/**
 * Nino Project — v0.9.5-alpha
 * Author :: vlxyzo - shosuc3ll
 * License :: MIT
 * Repository :: https://github.com/vlxyzo/nino
 * Support :: https://saweria.co/vlxyzo
 */

import { randomBytes } from 'node:crypto';
import { bot, ids, limit, message as msgCfg, setting, socmed } from '../config.js';
import { log } from '#lib/logger.js';
import { block, btn, editRich, rt, sendRich } from '#lib/message.js';
import { awayCooldown, cmdCooldown, findDym, makeCd } from '#lib/utils.js';
import { GlobCache } from './cache.js';
import { db } from './database.js';
import { findCallback, findCommand, plugins } from './loader.js';

const dym_threshold = 60;
const dym_ttl_ms = 5 * 60_000;
const admin_cache_ttl_ms = 60_000;
const channel_cache_ttl_ms = 60 * 60_000;
const anon_admin_id = '1087968824';
const member_ok = new Set(['creator', 'administrator', 'member']);
const media_keys = [
	'photo',
	'video',
	'animation',
	'audio',
	'voice',
	'document',
	'sticker',
	'video_note',
];

const sorted_prefixes = [...setting.prefix].filter(Boolean).sort((a, b) => b.length - a.length);
const primary_prefix = setting.prefix[0] ?? '/';

const html_tag_re =
	/(<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|tg-spoiler)>|\{[a-zA-Z0-9_]+\})/gi;
const tag_styles = Object.freeze({
	b: 'bold',
	strong: 'bold',
	i: 'italic',
	em: 'italic',
	u: 'underline',
	ins: 'underline',
	s: 'strike',
	strike: 'strike',
	del: 'strike',
	code: 'code',
	'tg-spoiler': 'spoiler',
});

const dymCache = GlobCache.createCache('dym_actions', { maxSize: 10_000, ttl: dym_ttl_ms });
const adminCache = GlobCache.createCache('chat_admins', {
	maxSize: 2_000,
	ttl: admin_cache_ttl_ms,
});

const banNoticeCd = makeCd('ban_notice', { maxSize: 20_000 });
const joinCheckCd = makeCd('join_check', { maxSize: 20_000 });
const isOwnerId = id => Boolean(ids.owner) && String(id) === ids.owner;
const isGroupChat = chat => chat?.type === 'group' || chat?.type === 'supergroup';
const isPrivateChat = chat => chat?.type === 'private';

function toPlainString(nodes) {
	return nodes
		.map(node => {
			if (typeof node === 'string') return node;
			if (Array.isArray(node)) return toPlainString(node);
			if (node && typeof node === 'object') {
				if (typeof node.text === 'string') return node.text;
				if (Array.isArray(node.text)) return toPlainString(node.text);
			}
			return '';
		})
		.join('');
}

function wrapInline(style, nodes) {
	if (!nodes.length) return null;
	if (style === 'code') return rt.code(toPlainString(nodes));
	const content = nodes.length === 1 ? nodes[0] : nodes;
	return rt[style](content);
}

function parseInline(raw, vars = {}) {
	const stack = [{ tag: null, style: null, nodes: [] }];
	const parts = String(raw ?? '').split(html_tag_re);

	for (const part of parts) {
		if (!part) continue;

		if (part.startsWith('{') && part.endsWith('}')) {
			const val = vars[part.slice(1, -1)];
			if (val !== undefined && val !== null && val !== '') {
				stack[stack.length - 1].nodes.push(typeof val === 'number' ? String(val) : val);
			}
			continue;
		}

		const tagMatch = part.match(/^<(\/?)([a-z-]+)>$/i);
		if (tagMatch) {
			const closing = tagMatch[1] === '/';
			const tag = tagMatch[2].toLowerCase();
			const style = tag_styles[tag];
			if (!style) continue;

			if (!closing) {
				stack.push({ tag, style, nodes: [] });
				continue;
			}

			let idx = -1;
			for (let i = stack.length - 1; i > 0; i--) {
				if (stack[i].tag === tag) {
					idx = i;
					break;
				}
			}

			if (idx === -1) continue;

			while (stack.length > idx) {
				const frame = stack.pop();
				const wrapped = wrapInline(frame.style, frame.nodes);
				if (wrapped) stack[stack.length - 1].nodes.push(wrapped);
			}
			continue;
		}

		stack[stack.length - 1].nodes.push(part);
	}

	while (stack.length > 1) {
		const frame = stack.pop();
		const wrapped = wrapInline(frame.style, frame.nodes);
		if (wrapped) stack[stack.length - 1].nodes.push(wrapped);
	}

	const root = stack[0].nodes;
	return root.length === 1 ? root[0] : root.length ? root : '';
}

export function parseMsgBlocks(key, vars = {}) {
	const template = String(msgCfg[key] ?? '');
	if (!template) return [];

	const blocks = [];
	const segments = template.split(/(<blockquote>[\s\S]*?<\/blockquote>)/gi);

	for (const seg of segments) {
		if (!seg.trim()) continue;
		const quoteMatch = seg.match(/^<blockquote>([\s\S]*?)<\/blockquote>$/i);
		if (quoteMatch) {
			const inner = quoteMatch[1]
				.split(/\n{2,}/)
				.map(chunk => chunk.trim())
				.filter(Boolean)
				.map(chunk => block.paragraph(parseInline(chunk, vars)));
			if (inner.length) blocks.push(block.blockquote(inner));
			continue;
		}

		for (const chunk of seg.split(/\n{2,}/)) {
			const trimmed = chunk.trim();
			if (!trimmed) continue;
			blocks.push(block.paragraph(parseInline(trimmed, vars)));
		}
	}

	return blocks;
}

function toTimeNode(iso) {
	if (!iso) return 'Unknown';
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return String(iso);
	return rt.time(Math.floor(ms / 1000), iso, 'wDT');
}

function makeBar(current, max, slots = 6) {
	const ratio = max > 0 ? Math.max(0, Math.min(1, current / max)) : 0;
	const filled = Math.round(ratio * slots);
	return `${'▰'.repeat(filled)}${'▱'.repeat(slots - filled)}`;
}

function getChannelUrl() {
	const raw = ids.channel?.trim() ?? '';
	if (raw.startsWith('@')) return `https://t.me/${raw.slice(1)}`;
	return socmed.channel || '';
}

function hasAnyMedia(msg) {
	if (!msg) return false;
	return media_keys.some(key => Boolean(msg[key]));
}

function formatSender(from) {
	if (!from) return 'unknown';
	return from.username ? `@${from.username}` : `${from.first_name ?? 'user'} (${from.id})`;
}

function parseCommand(rawText, botUsername) {
	const trimmed = String(rawText ?? '').trim();
	if (!trimmed) return null;

	const prefix = sorted_prefixes.find(p => trimmed.startsWith(p));
	if (!prefix) return null;

	const afterPrefix = trimmed.slice(prefix.length);
	if (!afterPrefix || /^\s/.test(afterPrefix)) return null;

	const spaceIdx = afterPrefix.search(/\s/);
	const rawCmd = spaceIdx === -1 ? afterPrefix : afterPrefix.slice(0, spaceIdx);
	const rawArgsText = spaceIdx === -1 ? '' : afterPrefix.slice(spaceIdx).trim();
	const atIdx = rawCmd.indexOf('@');
	let command = rawCmd.toLowerCase();

	if (atIdx !== -1) {
		const target = rawCmd.slice(atIdx + 1).toLowerCase();
		const me = botUsername?.toLowerCase();
		if (!me || target !== me) return null;
		command = rawCmd.slice(0, atIdx).toLowerCase();
	}

	if (!command) return null;
	return {
		prefix,
		command,
		text: rawArgsText,
		args: rawArgsText ? rawArgsText.split(/\s+/) : [],
	};
}

function buildCloseBtn(ownerId, style = 'link') {
	return btn.callback('Close', `ui:close:${ownerId}`, { style });
}

function buildAlertRich(key, vars = {}, { buttons, footer } = {}) {
	const content = [block.blockquote(parseMsgBlocks(key, vars))];
	if (Array.isArray(buttons) && buttons.length) content.push(block.buttons(buttons, 'left'));
	if (footer) content.push(block.footer(footer));
	return { blocks: content };
}

function buildBanRich(isGroup, ban) {
	const key = isGroup ? 'groupBanned' : 'banned';
	const content = [
		block.blockquote(
			parseMsgBlocks(key, {
				bot: bot.name,
				reason: ban?.reason || 'No reason provided',
				since: toTimeNode(ban?.banned_at),
			})
		),
	];

	if (ban?.expires_at) {
		content.push(
			block.table(
				[[block.cell(rt.bold('Expires')), block.cell(toTimeNode(ban.expires_at))]],
				{ is_compact: true }
			)
		);
	}

	if (socmed.telegram) {
		content.push(
			block.buttons([btn.url('Contact Owner', socmed.telegram, { style: 'primary' })], 'left')
		);
	}

	content.push(block.footer(`${bot.name} · v${bot.version}`));
	return { blocks: content };
}

function buildPremiumRich({ isGroup, senderId, prefix, cmdName, user, group }) {
	const rows = [
		[
			block.cell('Tier', { is_header: true }),
			block.cell('User / Day', { is_header: true, align: 'center' }),
			block.cell('Group / Day', { is_header: true, align: 'center' }),
		],
		[
			block.cell('Free'),
			block.cell(String(limit.user.default), { align: 'center' }),
			block.cell(String(limit.group.default), { align: 'center' }),
		],
		[
			block.cell(rt.bold('Premium')),
			block.cell(rt.bold(String(limit.user.premium)), { align: 'center' }),
			block.cell(rt.bold(String(limit.group.premium)), { align: 'center' }),
		],
	];

	const statusRows = [];
	if (cmdName)
		statusRows.push([
			block.cell(rt.bold('Locked')),
			block.cell(rt.code(`${prefix}${cmdName}`)),
		]);

	if (user) {
		const maxU = user.is_premium ? limit.user.premium : limit.user.default;
		statusRows.push([
			block.cell(rt.bold('Your Quota')),
			block.cell(`${makeBar(user.user_limit, maxU)} ${user.user_limit}/${maxU}`),
		]);
	}

	if (isGroup && group) {
		const maxG = group.is_premium ? limit.group.premium : limit.group.default;
		statusRows.push([
			block.cell(rt.bold('Group Quota')),
			block.cell(`${makeBar(group.group_limit, maxG)} ${group.group_limit}/${maxG}`),
		]);
	}

	const buttons = [btn.callback('View Plans', `prem:info:${senderId}`, { style: 'primary' })];
	if (socmed.telegram) {
		buttons.push(btn.url('Contact Owner', socmed.telegram, { style: 'success' }));
	}
	buttons.push(buildCloseBtn(senderId));

	const upgradeSteps = [
		block.listItem(rt.join('Run ', rt.command(`${prefix}premium`), ' to check plan details.')),
	];

	if (socmed.telegram) {
		upgradeSteps.push(
			block.listItem(
				rt.join(
					'Message owner ',
					rt.url(`@${socmed.telegram.split('/').pop()}`, socmed.telegram),
					'.'
				)
			)
		);
	}

	return {
		blocks: [
			block.heading(isGroup ? '💎 Premium Group Required' : '💎 Premium Required', 2),
			block.blockquote(
				parseMsgBlocks(isGroup ? 'groupPremium' : 'premium', {
					premium: rt.command(`${prefix}premium`),
				})
			),

			block.table(rows, { is_bordered: true, is_striped: true, is_compact: true }),
			...(statusRows.length ? [block.table(statusRows, { is_compact: true })] : []),
			block.details('How to upgrade', [block.list(upgradeSteps)]),
			block.buttons(buttons, 'left'),
			block.footer(`${bot.name} · v${bot.version}`),
		],
	};
}

function buildPremiumInfoRich({ senderId, user, group, isGroup }) {
	const userMax = user.is_premium ? limit.user.premium : limit.user.default;
	const statusRows = [
		[block.cell(rt.bold('Account')), block.cell(user.is_premium ? 'Premium' : 'Free')],
		[
			block.cell(rt.bold('User Limit')),
			block.cell(`${makeBar(user.user_limit, userMax)} ${user.user_limit}/${userMax}`),
		],
	];

	if (user.is_premium && user.premium_expires_at) {
		statusRows.push([
			block.cell(rt.bold('Expires')),
			block.cell(toTimeNode(user.premium_expires_at)),
		]);
	}

	if (isGroup && group) {
		const groupMax = group.is_premium ? limit.group.premium : limit.group.default;
		statusRows.push(
			[block.cell(rt.bold('Group Tier')), block.cell(group.is_premium ? 'Premium' : 'Free')],
			[
				block.cell(rt.bold('Group Limit')),
				block.cell(
					`${makeBar(group.group_limit, groupMax)} ${group.group_limit}/${groupMax}`
				),
			]
		);

		if (group.is_premium && group.premium_expires_at) {
			statusRows.push([
				block.cell(rt.bold('Group Exp')),
				block.cell(toTimeNode(group.premium_expires_at)),
			]);
		}
	}

	const compareRows = [
		[
			block.cell('Tier', { is_header: true }),
			block.cell('User / Day', { is_header: true, align: 'center' }),
			block.cell('Group / Day', { is_header: true, align: 'center' }),
		],
		[
			block.cell('Free'),
			block.cell(String(limit.user.default), { align: 'center' }),
			block.cell(String(limit.group.default), { align: 'center' }),
		],
		[
			block.cell(rt.bold('Premium')),
			block.cell(rt.bold(String(limit.user.premium)), { align: 'center' }),
			block.cell(rt.bold(String(limit.group.premium)), { align: 'center' }),
		],
	];

	const buttons = [
		btn.copy(`Copy ${primary_prefix}premium`, `${primary_prefix}premium`, { style: 'primary' }),
	];
	if (socmed.telegram) {
		buttons.push(btn.url('Contact Owner', socmed.telegram, { style: 'success' }));
	}
	buttons.push(buildCloseBtn(senderId));

	return {
		blocks: [
			block.heading('💎 Premium Status & Plans', 2),
			block.table(statusRows, { is_compact: true, is_striped: true }),
			block.table(compareRows, { is_bordered: true, is_striped: true, is_compact: true }),
			block.buttons(buttons, 'left'),
			block.footer(`${bot.name} · daily reset 00:00 ${setting.timezone}`),
		],
	};
}

function buildLimitRich({ key, vars, senderId, current, max }) {
	const buttons = [btn.callback('View Plans', `prem:info:${senderId}`, { style: 'primary' })];
	if (socmed.telegram) {
		buttons.push(btn.url('Contact Owner', socmed.telegram, { style: 'success' }));
	}
	buttons.push(buildCloseBtn(senderId));

	return {
		blocks: [
			block.blockquote(parseMsgBlocks(key, vars)),
			block.table(
				[
					[
						block.cell(rt.bold('Remaining')),
						block.cell(`${makeBar(current, max)} ${current}/${max}`),
					],
				],
				{ is_compact: true }
			),
			block.buttons(buttons, 'left'),
			block.footer(`${bot.name} · resets 00:00 ${setting.timezone}`),
		],
	};
}

function buildJoinRich(senderId) {
	const url = getChannelUrl();
	const buttons = [];
	if (url) buttons.push(btn.url('Join Channel', url, { style: 'primary' }));
	buttons.push(btn.callback('Verify', `ch:check:${senderId}`, { style: 'success' }));
	buttons.push(buildCloseBtn(senderId));

	return buildAlertRich(
		'notJoined',
		{ channel: url ? rt.url(ids.channel || 'Channel', url) : ids.channel || 'our channel' },
		{ buttons, footer: `${bot.name} · membership check` }
	);
}

function buildDymRich({ token, prefix, typed, match, plugin }) {
	const pct = Number.parseInt(match.similarity, 10) || 0;
	const suggested = `${prefix}${match.command}`;
	const runLabel = suggested.length > 20 ? `Run ${suggested.slice(0, 19)}…` : `Run ${suggested}`;
	const rows = [
		[block.cell(rt.bold('Typed')), block.cell(rt.code(`${prefix}${typed}`))],
		[block.cell(rt.bold('Suggested')), block.cell(rt.command(suggested))],
		[block.cell(rt.bold('Match')), block.cell(`${makeBar(pct, 100, 5)} ${match.similarity}`)],
	];

	if (plugin?.usage) {
		rows.push([
			block.cell(rt.bold('Usage')),
			block.cell(rt.code(`${suggested} ${plugin.usage}`)),
		]);
	}

	const content = [
		block.blockquote(
			parseMsgBlocks('didyoumean', {
				command: rt.command(suggested),
				similarity: rt.bold(match.similarity),
			})
		),
		block.table(rows, { is_compact: true, is_striped: true }),
	];

	const desc = plugin?.description || plugin?.help;
	if (desc) {
		content.push(block.details('Command info', [block.paragraph(String(desc))]));
	}

	content.push(
		block.buttons(
			[
				btn.callback(runLabel, `dym:run:${token}`, { style: 'success' }),
				btn.callback('Dismiss', `dym:no:${token}`, { style: 'danger' }),
			],
			'left'
		),
		block.footer(`${bot.name} · expires in 5m`)
	);

	return { blocks: content };
}

async function replyRichSafe(ctx, rich, opts = {}) {
	const replyTo = opts.replyTo ?? ctx.message?.message_id;
	const sendOpts = {
		...opts,
		...(opts.reply_parameters === undefined && replyTo != null
			? { reply_parameters: { message_id: replyTo } }
			: {}),
	};
	delete sendOpts.replyTo;

	try {
		return await sendRich(ctx, rich, sendOpts);
	} catch (err) {
		const desc = String(err?.message ?? '').toLowerCase();

		if (sendOpts.reply_parameters && desc.includes('message to be replied not found')) {
			const { reply_parameters: _, ...retryOpts } = sendOpts;
			return sendRich(ctx, rich, retryOpts);
		}

		if (
			err?.code === 403 ||
			desc.includes('chat not found') ||
			desc.includes('bot was kicked')
		) {
			log.debug(`sendRich skipped (${err?.code ?? 'ERR'}): ${err?.message}`);
			return null;
		}
		throw err;
	}
}

async function editRichSafe(ctx, rich, opts = {}) {
	try {
		return await editRich(ctx, rich, opts);
	} catch (err) {
		const desc = String(err?.message ?? '').toLowerCase();
		if (
			desc.includes('message is not modified') ||
			desc.includes('message to edit not found')
		) {
			return null;
		}
		throw err;
	}
}

async function answerCbSafe(ctx, text, opts = {}) {
	try {
		await ctx.answerCbQuery(text, opts);
	} catch (err) {
		const desc = String(err?.message ?? '').toLowerCase();
		if (desc.includes('query is too old') || desc.includes('query id is invalid')) return;
		log.debug(`answerCbQuery failed: ${err?.message}`);
	}
}

async function getMemberStatus(ctx, chatId, userId) {
	const cacheKey = `${chatId}:${userId}`;
	const cached = adminCache.get(cacheKey);
	if (cached) return cached;

	const member = await ctx.telegram.getChatMember(chatId, userId);
	const info = {
		isAdmin: member.status === 'creator' || member.status === 'administrator',
		isMember:
			member_ok.has(member.status) ||
			(member.status === 'restricted' && member.is_member === true),
		status: member.status,
	};
	adminCache.set(cacheKey, info, admin_cache_ttl_ms);
	return info;
}

async function ensureChannelMember(ctx, user) {
	if (!ids.channel) return { ok: true };
	const checkedMs = user.channel_checked_at ? Date.parse(user.channel_checked_at) : 0;
	if (user.channel_joined && Date.now() - checkedMs < channel_cache_ttl_ms) {
		return { ok: true };
	}

	try {
		const member = await ctx.telegram.getChatMember(ids.channel, ctx.from.id);
		const joined =
			member_ok.has(member.status) ||
			(member.status === 'restricted' && member.is_member === true);
		db.setUserChannelStatus(ctx.from.id, joined);
		return { ok: joined };
	} catch (err) {
		log.warning(`Channel check failed for ${ids.channel}: ${err?.message}`);
		return { ok: false, checkError: true };
	}
}

async function handleAfkNotices(ctx, user, rawText, isGroup) {
	const senderId = String(ctx.from.id);

	if (user?.is_afk) {
		db.setUserAfk(senderId, false);
		await replyRichSafe(ctx, {
			blocks: [
				block.paragraph(
					rt.join('👋 ', rt.bold(ctx.from.first_name || 'You'), ' are back from AFK.')
				),
			],
		});
	}

	if (isPrivateChat(ctx.chat) && !isOwnerId(senderId)) {
		const ownerUser = ids.owner ? db.getUser(ids.owner) : null;
		if (setting.ownerAway || ownerUser?.is_afk) {
			const cd = awayCooldown.consume(`owner:${ctx.chat.id}:${senderId}`, '10m');
			if (cd.ok) {
				await replyRichSafe(
					ctx,
					buildAlertRich('ownerAway', {
						reason: ownerUser?.afk_reason || 'No reason provided',
						since: toTimeNode(ownerUser?.afk_since),
					})
				);
			}
		}
		return;
	}

	if (!isGroup) return;
	const afkUsers = db.getAfkUsers();
	if (!afkUsers.length) return;

	const afkById = new Map(afkUsers.map(u => [u.telegram_id, u]));
	const afkByUsername = new Map();
	for (const u of afkUsers) {
		if (u.username) afkByUsername.set(u.username.toLowerCase(), u);
	}

	const hitIds = new Set();
	const replyFromId = ctx.message?.reply_to_message?.from?.id;
	if (replyFromId && afkById.has(String(replyFromId))) {
		hitIds.add(String(replyFromId));
	}

	const entities = ctx.message?.entities ?? ctx.message?.caption_entities ?? [];
	for (const entity of entities) {
		if (entity.type === 'text_mention' && entity.user?.id) {
			const tid = String(entity.user.id);
			if (afkById.has(tid)) hitIds.add(tid);
		} else if (entity.type === 'mention' && rawText) {
			const uname = rawText
				.slice(entity.offset + 1, entity.offset + entity.length)
				.toLowerCase();
			const match = afkByUsername.get(uname);
			if (match) hitIds.add(match.telegram_id);
		}
	}

	hitIds.delete(senderId);

	for (const targetId of hitIds) {
		const target = afkById.get(targetId);
		const cd = awayCooldown.consume(`afk:${senderId}:${targetId}`, '5m');
		if (!cd.ok) continue;

		const isTargetOwner = isOwnerId(targetId);
		const label = target.username ? `@${target.username}` : target.first_name || 'User';
		await replyRichSafe(
			ctx,
			buildAlertRich(isTargetOwner ? 'ownerAway' : 'userAfk', {
				user: label,
				reason: target.afk_reason || 'No reason provided',
				since: toTimeNode(target.afk_since),
			})
		);
	}
}

function getLimitCost(plugin) {
	if (plugin.limit === true) return 1;
	const num = Number(plugin.limit);
	return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

async function sendDbError(ctx, isCallback = false) {
	if (isCallback) {
		await answerCbSafe(ctx, 'Database temporarily unavailable.', { show_alert: true });
		return;
	}
	await replyRichSafe(ctx, buildAlertRich('dbUnavailable'));
}

async function executePlugin(ctx, plugin, parsed, { user, group, fromDym = false } = {}) {
	const senderId = String(ctx.from.id);
	const isOwner = isOwnerId(senderId);
	const isGroup = isGroupChat(ctx.chat);
	const isPrivate = isPrivateChat(ctx.chat);
	const isAnonAdmin =
		isGroup && senderId === anon_admin_id && ctx.sender_chat?.id === ctx.chat.id;
	const { prefix, command, args, text } = parsed;
	const deny = (rich, opts) => replyRichSafe(ctx, rich, opts);

	if (plugin.disabled) {
		return deny(buildAlertRich('disabled'));
	}

	if (!isOwner && setting.maintenance) {
		return deny(buildAlertRich('maintenance'));
	}

	if (!isOwner && setting.mode === 'self') {
		return deny(buildAlertRich('selfMode'));
	}

	const groupBan = isGroup ? db.getBannedGroup(ctx.chat.id) : null;
	if (!isOwner && groupBan) {
		if (banNoticeCd.consume(`g:${ctx.chat.id}`, '30s').ok) {
			await deny(buildBanRich(true, groupBan));
		}
		return;
	}

	const userBan = !isAnonAdmin ? db.getBannedUser(senderId) : null;
	if (!isOwner && userBan) {
		if (banNoticeCd.consume(`u:${senderId}`, '30s').ok) {
			await deny(buildBanRich(false, userBan));
		}
		return;
	}

	if (isGroup && !isOwner && group?.group_setting?.muted === true && !plugin.adminOnly) {
		return deny(buildAlertRich('groupMuted'));
	}

	if (plugin.ownerOnly && !isOwner) {
		return deny(buildAlertRich('owner'));
	}

	if (plugin.privateOnly && !isPrivate) {
		return deny(buildAlertRich('private'));
	}

	if (plugin.groupOnly && !isGroup) {
		return deny(buildAlertRich('group'));
	}

	let isAdmin = isAnonAdmin;
	let isBotAdmin = false;
	if (isGroup && (plugin.adminOnly || plugin.botAdmin)) {
		if (!isAdmin && !isOwner) {
			const member = await getMemberStatus(ctx, ctx.chat.id, ctx.from.id).catch(() => null);
			isAdmin = Boolean(member?.isAdmin);
		}

		if (plugin.adminOnly && !isAdmin && !isOwner) {
			return deny(buildAlertRich('adminOnly'));
		}

		if (plugin.botAdmin) {
			const botId = ctx.botInfo?.id;
			if (botId) {
				const botMember = await getMemberStatus(ctx, ctx.chat.id, botId).catch(() => null);
				isBotAdmin = Boolean(botMember?.isAdmin);
			}

			if (!isBotAdmin) return deny(buildAlertRich('botAdmin'));
		}
	}

	const needsDb = Boolean(
		plugin.register ||
		plugin.groupRegistered ||
		plugin.premiumOnly ||
		plugin.groupPremium ||
		plugin.joinChannel ||
		getLimitCost(plugin) > 0
	);

	if (needsDb && (user?._degraded || (isGroup && group?._degraded))) {
		return sendDbError(ctx, false);
	}

	if (!isOwner && plugin.register && !user?.is_registered) {
		return deny(
			buildAlertRich(
				'notRegistered',
				{ register: rt.command(`${primary_prefix}register`) },
				{
					buttons: [
						btn.copy(`Copy ${primary_prefix}register`, `${primary_prefix}register`, {
							style: 'primary',
						}),
						buildCloseBtn(senderId),
					],
				}
			)
		);
	}

	if (!isOwner && plugin.groupRegistered && isGroup && !group?.is_registered) {
		return deny(
			buildAlertRich(
				'groupNotRegistered',
				{ register: rt.command(`${primary_prefix}register`) },
				{
					buttons: [
						btn.copy(`Copy ${primary_prefix}register`, `${primary_prefix}register`, {
							style: 'primary',
						}),
						buildCloseBtn(senderId),
					],
				}
			)
		);
	}

	if (!isOwner && plugin.joinChannel && ids.channel && user) {
		const check = await ensureChannelMember(ctx, user);
		if (!check.ok) {
			return deny(check.checkError ? buildAlertRich('error') : buildJoinRich(senderId));
		}
	}

	if (!isOwner && plugin.groupPremium && isGroup && !group?.is_premium) {
		return deny(
			buildPremiumRich({ isGroup: true, senderId, prefix, cmdName: command, user, group })
		);
	}

	if (!isOwner && plugin.premiumOnly && !user?.is_premium) {
		return deny(buildPremiumRich({ isGroup, senderId, prefix, cmdName: command, user, group }));
	}

	if (plugin.reply && !ctx.message?.reply_to_message) {
		return deny(buildAlertRich('replyRequired'));
	}

	if (plugin.media && !hasAnyMedia(ctx.message) && !hasAnyMedia(ctx.message?.reply_to_message)) {
		return deny(buildAlertRich('mediaRequired'));
	}

	if (plugin.args && !text) {
		const format = `${prefix}${command} ${plugin.example || plugin.usage || '<args>'}`.trim();
		return deny(
			buildAlertRich(
				'missingArgs',
				{ format },
				{
					buttons: [btn.copy('Copy Example', format, { style: 'primary' })],
				}
			)
		);
	}

	const cooldownSec = plugin.cooldown ?? setting.cooldown;
	if (!isOwner && cooldownSec > 0) {
		const cd = cmdCooldown.consume(`${senderId}:${plugin._key}`, `${cooldownSec}s`);
		if (!cd.ok) {
			return deny(buildAlertRich('cooldown', { time: cd.remainingText }));
		}
	}

	const cost = getLimitCost(plugin);
	const useGroupLimit = Boolean(isGroup && plugin.groupLimit);
	let charged = false;

	if (!isOwner && cost > 0) {
		const res = useGroupLimit
			? db.consumeGroupLimit(ctx.chat.id, cost)
			: db.consumeUserLimit(senderId, cost);
		if (!res.ok) {
			const maxQuota = useGroupLimit
				? group?.is_premium
					? limit.group.premium
					: limit.group.default
				: user?.is_premium
					? limit.user.premium
					: limit.user.default;
			const emptyKey = useGroupLimit ? 'groupLimit' : 'limit';
			const key = res.remaining > 0 ? 'limitNotEnough' : emptyKey;
			return deny(
				buildLimitRich({
					key,
					vars: {
						target: useGroupLimit ? 'group' : 'user',
						cost,
						remaining: res.remaining,
					},
					senderId,
					current: res.remaining,
					max: maxQuota,
				})
			);
		}
		charged = true;
	}

	const env = {
		args,
		text,
		command,
		prefix,
		usedPrefix: `${prefix}${command}`,
		isOwner,
		isGroup,
		isPrivate,
		isAdmin,
		isBotAdmin,
		user,
		group,
		fromDym,
		replyRich: (rich, opts) => replyRichSafe(ctx, rich, opts),
		msg: parseMsgBlocks,
		plugins,
	};

	log.user(formatSender(ctx.from), `${prefix}${command}`);

	try {
		await plugin.run(ctx, env);
	} catch (err) {
		if (charged) {
			if (useGroupLimit) db.addGroupLimit(ctx.chat.id, cost);
			else db.addUserLimit(senderId, cost);
		}
		log.error(`Plugin ${plugin._key} failed (update ${ctx.update.update_id}):`, err);
		await deny(buildAlertRich('error', {}, { footer: `Ref: ${ctx.update.update_id}` })).catch(
			() => {}
		);
	}
}

async function handleDymCallback(ctx, action, token) {
	const entry = dymCache.get(token);
	if (!entry) {
		await answerCbSafe(ctx, 'Suggestion expired.', { show_alert: true });
		return;
	}

	const senderId = String(ctx.from.id);
	if (senderId !== entry.userId && !isOwnerId(senderId)) {
		await answerCbSafe(ctx, 'Only the sender can use this button.', { show_alert: true });
		return;
	}

	dymCache.delete(token);

	if (action === 'no') {
		await answerCbSafe(ctx, 'Dismissed');
		try {
			await ctx.deleteMessage();
		} catch {
			await editRichSafe(ctx, {
				blocks: [block.paragraph(rt.italic('Suggestion dismissed.'))],
			});
		}
		return;
	}

	const plugin = findCommand(entry.command);
	if (!plugin) {
		await answerCbSafe(ctx, 'Command is no longer available.', { show_alert: true });
		return;
	}

	await answerCbSafe(ctx, `Running ${entry.prefix}${entry.command}...`);
	await editRichSafe(ctx, {
		blocks: [
			block.paragraph(
				rt.join('Executed ', rt.command(`${entry.prefix}${entry.command}`), '.')
			),
		],
	});

	const user = await db.ensureUser(ctx.from);
	const group = isGroupChat(ctx.chat) ? await db.ensureGroup(ctx.chat) : null;

	await executePlugin(
		ctx,
		plugin,
		{ prefix: entry.prefix, command: entry.command, args: entry.args, text: entry.text },
		{ user, group, fromDym: true }
	);
}

async function handleInternalCallback(ctx, data) {
	const senderId = String(ctx.from.id);

	const dymMatch = data.match(/^dym:(run|no):([A-Za-z0-9_-]{6,16})$/);
	if (dymMatch) {
		await handleDymCallback(ctx, dymMatch[1], dymMatch[2]);
		return true;
	}

	const closeMatch = data.match(/^ui:close:(\d{1,19})$/);
	if (closeMatch) {
		if (senderId !== closeMatch[1] && !isOwnerId(senderId)) {
			await answerCbSafe(ctx, 'Only the sender can close this.', { show_alert: true });
			return true;
		}

		await answerCbSafe(ctx, 'Closed');
		await ctx.deleteMessage().catch(() => {});
		return true;
	}

	const premMatch = data.match(/^prem:info:(\d{1,19})$/);
	if (premMatch) {
		if (senderId !== premMatch[1] && !isOwnerId(senderId)) {
			await answerCbSafe(ctx, 'Tap View Plans from your own message.', { show_alert: true });
			return true;
		}

		const user = await db.ensureUser(ctx.from, { touch: false });
		const isGroup = isGroupChat(ctx.chat);
		const group = isGroup ? await db.ensureGroup(ctx.chat, { touch: false }) : null;
		if (user?._degraded || (isGroup && group?._degraded)) {
			await sendDbError(ctx, true);
			return true;
		}

		await answerCbSafe(ctx);
		await editRichSafe(ctx, buildPremiumInfoRich({ senderId, user, group, isGroup }));
		return true;
	}

	const chMatch = data.match(/^ch:check:(\d{1,19})$/);
	if (chMatch) {
		if (senderId !== chMatch[1] && !isOwnerId(senderId)) {
			await answerCbSafe(ctx, 'This verification button is for another user.', {
				show_alert: true,
			});
			return true;
		}

		const cd = joinCheckCd.consume(senderId, '5s');
		if (!cd.ok) {
			await answerCbSafe(ctx, `Wait ${cd.remainingText} before checking again.`, {
				show_alert: true,
			});
			return true;
		}

		const user = await db.ensureUser(ctx.from, { touch: false });
		if (!user || user._degraded) {
			await sendDbError(ctx, true);
			return true;
		}

		const check = await ensureChannelMember(ctx, { ...user, channel_joined: false });
		if (check.checkError) {
			await answerCbSafe(ctx, 'Unable to verify membership right now.', { show_alert: true });
			return true;
		}

		if (!check.ok) {
			await answerCbSafe(ctx, 'You have not joined the channel yet.', { show_alert: true });
			return true;
		}

		await answerCbSafe(ctx, 'Verified!');
		await editRichSafe(ctx, {
			blocks: [
				block.heading('✅ Membership Verified', 3),
				block.paragraph('You can run your command again now.'),
				block.buttons([buildCloseBtn(senderId)], 'left'),
			],
		});
		return true;
	}

	return false;
}

async function handleCallback(ctx) {
	const data = ctx.callbackQuery?.data;
	if (!data || !ctx.from || ctx.from.is_bot) return;

	if (await handleInternalCallback(ctx, data)) return;

	const plugin = findCallback(data);
	if (!plugin) {
		await answerCbSafe(ctx);
		return;
	}

	const senderId = String(ctx.from.id);
	const isOwner = isOwnerId(senderId);

	if (plugin.disabled) {
		return answerCbSafe(ctx, 'This command is currently disabled.', { show_alert: true });
	}

	if (!isOwner && setting.maintenance) {
		return answerCbSafe(ctx, 'Bot is under maintenance.', { show_alert: true });
	}

	if (!isOwner && setting.mode === 'self') {
		return answerCbSafe(ctx, 'Bot is in private mode.', { show_alert: true });
	}

	if (plugin.ownerOnly && !isOwner) {
		return answerCbSafe(ctx, 'Owner only.', { show_alert: true });
	}

	if (!isOwner && db.isUserBanned(senderId)) {
		return answerCbSafe(ctx, 'You are banned.', { show_alert: true });
	}

	const isGroup = isGroupChat(ctx.chat);
	const user = await db.ensureUser(ctx.from);
	const group = isGroup ? await db.ensureGroup(ctx.chat) : null;

	try {
		await plugin.onCallback(ctx, {
			data,
			isOwner,
			isGroup,
			isPrivate: isPrivateChat(ctx.chat),
			user,
			group,
			replyRich: (rich, opts) => replyRichSafe(ctx, rich, opts),
			editRich: (rich, opts) => editRichSafe(ctx, rich, opts),
			answerCb: (text, opts) => answerCbSafe(ctx, text, opts),
			msg: parseMsgBlocks,
			plugins,
		});
	} catch (err) {
		log.error(`Callback ${plugin._key} failed (update ${ctx.update.update_id}):`, err);
		await answerCbSafe(ctx, 'Something went wrong. Please try again.', { show_alert: true });
	}
}

async function handleMessage(ctx) {
	if (!ctx.message || !ctx.from || ctx.from.is_bot) return;

	const senderId = String(ctx.from.id);
	const isGroup = isGroupChat(ctx.chat);
	const isAnonAdmin =
		isGroup && senderId === anon_admin_id && ctx.sender_chat?.id === ctx.chat.id;
	const rawText = ctx.message.text ?? ctx.message.caption ?? '';

	const user = isAnonAdmin ? null : await db.ensureUser(ctx.from);
	const group = isGroup ? await db.ensureGroup(ctx.chat) : null;

	await handleAfkNotices(ctx, user, rawText, isGroup);

	const parsed = parseCommand(rawText, ctx.botInfo?.username);
	if (!parsed) return;

	const plugin = findCommand(parsed.command);
	if (plugin) {
		await executePlugin(ctx, plugin, parsed, { user, group });
		return;
	}

	const isOwner = isOwnerId(senderId);
	if (!isOwner && (setting.maintenance || setting.mode === 'self' || db.isUserBanned(senderId))) {
		return;
	}

	if (!isOwner && isGroup && db.isGroupBanned(ctx.chat.id)) return;

	const match = findDym(parsed.command, plugins, dym_threshold, { isOwner });
	if (!match) return;

	const targetPlugin = findCommand(match.command);
	const token = randomBytes(6).toString('base64url');
	dymCache.set(token, {
		userId: senderId,
		chatId: String(ctx.chat.id),
		prefix: parsed.prefix,
		command: match.command,
		args: parsed.args,
		text: parsed.text,
	});

	await replyRichSafe(
		ctx,
		buildDymRich({
			token,
			prefix: parsed.prefix,
			typed: parsed.command,
			match,
			plugin: targetPlugin,
		})
	);
}

export function registerHandler(tgBot) {
	tgBot.on('callback_query', ctx =>
		handleCallback(ctx).catch(err =>
			log.error(`Unhandled callback error (update ${ctx.update.update_id}):`, err)
		)
	);

	tgBot.on('message', ctx =>
		handleMessage(ctx).catch(err =>
			log.error(`Unhandled message error (update ${ctx.update.update_id}):`, err)
		)
	);
}
