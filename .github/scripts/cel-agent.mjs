// Created by @vlxyzo <github.com/vlxyzo>
//
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const req = name => {
	const val = process.env[name]?.trim();
	if (!val) {
		console.error(`missing ${name}`);
		process.exit(1);
	}

	return val;
};

const apiKey = req('GEMINI_API_KEY');
const systemPrompt = req('CELESTIA_PROMPT');

const models = req('GEMINI_MODELS')
	.split(',')
	.map(m => m.trim())
	.filter(Boolean);

if (!models.length) {
	console.error('GEMINI_MODELS is empty');
	process.exit(1);
}

const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const eventName = process.env.GITHUB_EVENT_NAME;
const repo = process.env.GITHUB_REPOSITORY;
const botSlug = process.env.BOT_SLUG?.trim() || '';
const root = fs.realpathSync(process.cwd());
const max_steps = 6;
const max_edits = 5;
const max_bytes = 512 * 1024;

const run = (bin, args) =>
	execFileSync(bin, args, { encoding: 'utf8', maxBuffer: 5 * 1024 * 1024 });

const gh = args => run('gh', args).trim();
const git = args => run('git', args).trim();
const isEnv = file => /(^|\/)\.env(\.|$)/i.test(file);

const clip = (str, max = 14000) =>
	str && str.length > max ? `${str.slice(0, max)}\n...[truncated]` : str || '';

function safePath(input, write = false) {
	if (typeof input !== 'string' || !input.trim()) throw new Error('Invalid path');

	const clean = input.trim().replace(/\\/g, '/').replace(/^\.\//, '');
	if (path.isAbsolute(clean)) throw new Error('Path must be relative');

	const parts = clean.split('/');
	if (parts.includes('..') || parts[0] === '.git' || parts[0] === 'node_modules') {
		throw new Error(`blocked path: ${clean}`);
	}

	if (isEnv(clean)) throw new Error(`blocked env file: ${clean}`);
	if (write && parts[0] === '.github') throw new Error('Editing .github is disabled');

	const abs = path.resolve(root, clean);
	const rel = path.relative(root, abs);
	if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Outside repo: ${clean}`);

	let probe = abs;

	while (!fs.existsSync(probe)) {
		const parent = path.dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}

	if (fs.existsSync(probe)) {
		const realRel = path.relative(root, fs.realpathSync(probe));
		if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
			throw new Error(`Symlink outside repo: ${clean}`);
		}
	}

	return { abs, rel: rel.replace(/\\/g, '/') };
}

function listFiles({ dir = '' } = {}) {
	const args = ['ls-files'];
	if (dir?.trim() && dir.trim() !== '.') args.push('--', safePath(dir).rel);

	const files = run('git', args)
		.split('\n')
		.filter(f => f && !isEnv(f));
	return { total: files.length, truncated: files.length > 200, files: files.slice(0, 200) };
}

function readFile({ path: target, start_line = 1, end_line } = {}) {
	const { abs, rel } = safePath(target);
	if (!fs.existsSync(abs)) throw new Error(`Not found: ${rel}`);

	const stat = fs.statSync(abs);
	if (!stat.isFile()) throw new Error(`not a file: ${rel}`);
	if (stat.size > max_bytes) throw new Error(`File too large (${stat.size}B): ${rel}`);

	const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
	const start = Math.max(1, Number(start_line) || 1);
	const end = Math.min(
		lines.length,
		Math.max(start, Math.min(Number(end_line) || start + 199, start + 249))
	);

	const content = lines
		.slice(start - 1, end)
		.map((line, i) => `${start + i}: ${line}`)
		.join('\n');

	return {
		path: rel,
		total_lines: lines.length,
		start_line: start,
		end_line: end,
		content: clip(content, 12000),
	};
}

function searchCode({ query } = {}) {
	const q = String(query || '').trim();
	if (q.length < 2) throw new Error('Query needs at least 2 chars');
	let out = '';

	try {
		out = run('git', ['grep', '-n', '-I', '--max-count=5', '-F', '--', q]);
	} catch (err) {
		if (err.status === 1) return { query: q, matches: [] };
		throw err;
	}

	const matches = out
		.split('\n')
		.filter(line => line && !isEnv(line.split(':')[0] || ''))
		.slice(0, 40)
		.map(line => clip(line, 240));
	return { query: q, matches };
}

function botIdentity() {
	if (!botSlug) throw new Error('Missing BOT_SLUG');
	const login = `${botSlug}[bot]`;
	const { id } = JSON.parse(gh(['api', `users/${encodeURIComponent(login)}`]));
	return { name: login, email: `${id}+${login}@users.noreply.github.com` };
}

const READ_TOOLS = [
	{
		name: 'list_files',
		description: 'List tracked files in the repo.',
		parameters: {
			type: 'OBJECT',
			properties: {
				dir: { type: 'STRING', description: 'Optional relative directory.' },
			},
		},
	},
	{
		name: 'read_file',
		description: 'Read a repo file with line numbers ("N: " prefix is not part of the file).',
		parameters: {
			type: 'OBJECT',
			properties: {
				path: { type: 'STRING', description: 'Relative file path.' },
				start_line: { type: 'INTEGER', description: '1-based start line.' },
				end_line: { type: 'INTEGER', description: 'End line (max 250 lines per call).' },
			},
			required: ['path'],
		},
	},
	{
		name: 'search_code',
		description: 'Search literal text across the repo via git grep.',
		parameters: {
			type: 'OBJECT',
			properties: {
				query: { type: 'STRING', description: 'Literal search text.' },
			},
			required: ['query'],
		},
	},
];

const PR_TOOL = {
	name: 'create_pull_request',
	description:
		'Create a branch, apply minimal edits (no .github or .env), commit as the bot, and open a PR. Only call when explicitly asked.',
	parameters: {
		type: 'OBJECT',
		properties: {
			title: { type: 'STRING', description: 'Short PR title.' },
			summary: { type: 'STRING', description: 'Brief summary of what changed and why.' },
			branch_suffix: { type: 'STRING', description: 'Short lowercase slug.' },
			edits: {
				type: 'ARRAY',
				description:
					'Up to 5 edits. find must match exactly once (no line numbers). Use find="" only for new files.',
				items: {
					type: 'OBJECT',
					properties: {
						path: { type: 'STRING' },
						find: { type: 'STRING' },
						replace: { type: 'STRING' },
					},
					required: ['path', 'find', 'replace'],
				},
			},
		},
		required: ['title', 'summary', 'edits'],
	},
};

function stageEdits(edits) {
	if (!Array.isArray(edits) || !edits.length) throw new Error('empty edits');
	if (edits.length > max_edits) throw new Error(`Max ${max_edits} edits per PR`);

	const files = new Map();
	const created = new Set();
	let changed = 0;

	for (const edit of edits) {
		const { abs, rel } = safePath(edit?.path, true);
		if (typeof edit.find !== 'string' || typeof edit.replace !== 'string') {
			throw new Error(`find/replace must be strings (${rel})`);
		}

		const exists = fs.existsSync(abs);
		let current;
		if (files.has(rel)) {
			current = files.get(rel).content;
		} else if (exists) {
			const stat = fs.statSync(abs);
			if (!stat.isFile()) throw new Error(`Not a file: ${rel}`);
			if (stat.size > max_bytes) throw new Error(`File too large: ${rel}`);
			current = fs.readFileSync(abs, 'utf8');
		} else if (edit.find === '') {
			current = '';
			created.add(rel);
		} else {
			throw new Error(`Not found: ${rel} (use find="" to create)`);
		}

		let next;
		if (edit.find === '') {
			if (exists && !created.has(rel)) {
				throw new Error(`${rel} already exists; pass a unique find block`);
			}
			next = edit.replace;
		} else {
			const idx = current.indexOf(edit.find);
			if (idx === -1) throw new Error(`Find text not found in ${rel}`);
			if (current.indexOf(edit.find, idx + 1) !== -1) {
				throw new Error(`Find text matched multiple times in ${rel}`);
			}
			next = current.slice(0, idx) + edit.replace + current.slice(idx + edit.find.length);
		}

		if (next !== current || created.has(rel)) changed++;
		files.set(rel, { abs, content: next });
	}

	if (!changed) throw new Error('No file changes');
	return { files, created };
}

function openPr({ title, summary = '', branch_suffix = 'fix', edits }, ctx) {
	if (!ctx.allowPr) throw new Error('PR mode is off for this message');
	if (ctx.prUrl) throw new Error(`PR already opened: ${ctx.prUrl}`);

	const cleanTitle = String(title || '')
		.trim()
		.slice(0, 100);
	if (!cleanTitle) throw new Error('empty PR title');

	const { files, created } = stageEdits(edits);
	const base = event.repository?.default_branch || 'main';
	const head = git(['rev-parse', '--abbrev-ref', 'HEAD']);
	const prev = head === 'HEAD' ? git(['rev-parse', 'HEAD']) : head;
	const slug =
		String(branch_suffix || 'fix')
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 28) || 'fix';
	const tag = (process.env.GITHUB_RUN_ID || String(Date.now())).slice(-6);
	const branch = `cel/issue-${ctx.issueNumber}-${slug}-${tag}`;

	let branched = false;
	let pushed = false;

	try {
		git(['checkout', '-b', branch]);
		branched = true;

		for (const [rel, { abs, content }] of files) {
			fs.mkdirSync(path.dirname(abs), { recursive: true });
			fs.writeFileSync(abs, content, 'utf8');
			if (/\.(js|mjs|cjs)$/i.test(rel)) run('node', ['--check', abs]);
			else if (/\.json$/i.test(rel)) JSON.parse(content);
		}

		git(['add', '--', ...files.keys()]);
		if (!git(['diff', '--cached', '--stat'])) throw new Error('nothing staged to commit');

		const bot = botIdentity();
		git([
			'-c',
			`user.name=${bot.name}`,
			'-c',
			`user.email=${bot.email}`,
			'commit',
			'-m',
			cleanTitle,
		]);
		git(['push', '-u', 'origin', branch]);
		pushed = true;

		const body = [
			'<!-- celestia-bot -->',
			summary.trim() || cleanTitle,
			'',
			`Closes #${ctx.issueNumber}`,
			'',
			`<sub>${ctx.model} · cel-agent</sub>`,
		].join('\n');

		const prUrl = gh([
			'pr',
			'create',
			'--repo',
			repo,
			'--base',
			base,
			'--head',
			branch,
			'--title',
			cleanTitle,
			'--body',
			body,
		]);
		ctx.prUrl = prUrl;

		return { ok: true, branch, pr_url: prUrl, files: [...files.keys()] };
	} catch (err) {
		if (!pushed && branched) {
			try {
				git(['reset', '--hard']);
				for (const rel of created) fs.rmSync(files.get(rel).abs, { force: true });
				git(['checkout', prev]);
				git(['branch', '-D', branch]);
			} catch (e) {
				console.error('Rollback failed:', e.message);
			}
		}
		throw new Error(
			pushed ? `Pushed ${branch} but failed creating PR: ${err.message}` : err.message
		);
	}
}

async function callGemini(model, contents, tools) {
	const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
	const body = {
		system_instruction: { parts: [{ text: systemPrompt }] },
		contents,
		...(tools && { tools }),
	};

	const res = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
		body: JSON.stringify(body),
	});

	const raw = await res.text();
	if (res.ok) return { ok: true, data: JSON.parse(raw) };

	return {
		ok: false,
		retryable: [404, 429, 500, 503].includes(res.status),
		error: `${model} (${res.status}): ${raw.slice(0, 300)}`,
	};
}

async function runAgent(prompt, { issueNumber, allowPr }) {
	const ctx = { issueNumber, allowPr, prUrl: '', model: '' };
	const toolDecl = [{ function_declarations: allowPr ? [...READ_TOOLS, PR_TOOL] : READ_TOOLS }];
	const handlers = {
		list_files: listFiles,
		read_file: readFile,
		search_code: searchCode,
		create_pull_request: args => openPr(args, ctx),
	};

	let lastError = '';
	for (const model of models) {
		const contents = [{ role: 'user', parts: [{ text: prompt }] }];
		ctx.model = model;
		let rotated = false;

		for (let step = 0; step < max_steps; step++) {
			const resp = await callGemini(model, contents, step < max_steps - 1 ? toolDecl : null);
			if (!resp.ok) {
				lastError = resp.error;
				if (resp.retryable && !ctx.prUrl) {
					console.error(`${model} failed, trying next`);
					rotated = true;
					break;
				}
				if (ctx.prUrl) return { model, text: `PR opened: ${ctx.prUrl}`, prUrl: ctx.prUrl };
				throw new Error(resp.error);
			}

			const content = resp.data.candidates?.[0]?.content;
			const parts = content?.parts || [];
			const calls = parts.map(p => p.functionCall || p.function_call).filter(Boolean);
			const text = parts
				.filter(p => p.text && !p.thought)
				.map(p => p.text)
				.join('')
				.trim();

			if (!calls.length) {
				if (text) return { model, text, prUrl: ctx.prUrl };
				if (ctx.prUrl) return { model, text: `PR opened: ${ctx.prUrl}`, prUrl: ctx.prUrl };
				lastError = `${model}: empty response`;
				rotated = true;
				break;
			}

			contents.push(content);
			const replies = calls.map(fc => {
				console.log(`tool ${fc.name}`, JSON.stringify(fc.args || {}).slice(0, 160));
				try {
					const fn = Object.hasOwn(handlers, fc.name) ? handlers[fc.name] : null;
					if (!fn) throw new Error(`Unknown tool: ${fc.name}`);
					return {
						function_response: {
							name: fc.name,
							response: { result: fn(fc.args || {}) },
						},
					};
				} catch (err) {
					console.error(`Tool ${fc.name} error:`, err.message);
					return {
						function_response: { name: fc.name, response: { error: err.message } },
					};
				}
			});
			contents.push({ role: 'user', parts: replies });
		}

		if (ctx.prUrl) return { model, text: `PR opened: ${ctx.prUrl}`, prUrl: ctx.prUrl };
		if (!rotated) lastError = `${model}: hit max steps (${max_steps})`;
	}

	throw new Error(`All models failed: ${lastError}`);
}

async function main() {
	let number;
	let isPr = false;
	let task = '';

	if (eventName === 'pull_request') {
		number = event.pull_request.number;
		isPr = true;
		task = 'Review this PR briefly: real bugs, memory/perf concerns, and concrete fixes.';
	} else if (eventName === 'issue_comment') {
		const body = (event.comment.body || '').trim();
		if (!/(?:^|\s)@cel(?:estia)?\b/i.test(body)) {
			console.log('No @cel mention, skipping');
			return;
		}
		number = event.issue.number;
		isPr = Boolean(event.issue.pull_request);
		task = body;
	} else {
		return;
	}

	const allowPr =
		eventName === 'issue_comment' &&
		!isPr &&
		(/(?:^|\s)@cel(?:estia)?\s+(?:pr|apply|commit)\b/i.test(task) ||
			/\b(?:bikin(?:in)?|buat(?:in)?|open|create)\s+pr\b/i.test(task));

	let context;
	if (isPr) {
		const info = gh([
			'pr',
			'view',
			String(number),
			'--repo',
			repo,
			'--json',
			'title,body,author,files,comments',
		]);
		let diff = '';
		try {
			diff = clip(gh(['pr', 'diff', String(number), '--repo', repo]));
		} catch {
			diff = '(diff unavailable or too large)';
		}
		context = `PR #${number}\nInfo: ${clip(info, 8000)}\n\nDiff:\n${diff}`;
	} else {
		const info = gh([
			'issue',
			'view',
			String(number),
			'--repo',
			repo,
			'--json',
			'title,body,author,comments',
		]);
		context = `Issue #${number}\nInfo: ${clip(info, 10000)}`;
	}

	const mode = allowPr
		? 'PR mode is enabled: you may call create_pull_request once the change is clear.'
		: 'Read-only mode: do not claim you edited files or opened a PR.';

	const prompt = `${context}\n\n${mode}\n\nLatest request:\n${task}`;
	const { model, text, prUrl } = await runAgent(prompt, { issueNumber: number, allowPr });
	const prLine = prUrl && !text.includes(prUrl) ? `\n\nPR: ${prUrl}` : '';
	const reply = `<!-- celestia-bot -->\n${text}${prLine}\n\n<sub>${model} · cel-agent</sub>`;
	const cmd = isPr ? 'pr' : 'issue';

	gh([cmd, 'comment', String(number), '--repo', repo, '--body', reply]);
	console.log(`commented on #${number} via ${model}${prUrl ? ` (${prUrl})` : ''}`);
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
