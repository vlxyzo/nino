import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const apiKey = (process.env.GEMINI_API_KEY || '').trim();
const systemPrompt = (process.env.CELESTIA_PROMPT || '').trim();
const models = (process.env.GEMINI_MODELS || '')
	.split(',')
	.map(m => m.trim())
	.filter(Boolean);

if (!apiKey) {
	console.error('GEMINI_API_KEY belum di-set di GitHub Secrets.');
	process.exit(1);
}
if (!systemPrompt) {
	console.error('CELESTIA_PROMPT belum di-set di GitHub Secrets.');
	process.exit(1);
}
if (models.length === 0) {
	console.error('GEMINI_MODELS belum di-set di GitHub Variables.');
	process.exit(1);
}

const eventPath = process.env.GITHUB_EVENT_PATH;
const eventName = process.env.GITHUB_EVENT_NAME;
const repo = process.env.GITHUB_REPOSITORY;
const botSlug = (process.env.BOT_SLUG || '').trim();
const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
const repoRoot = fs.realpathSync(process.cwd());

const MAX_STEPS = 6;
const MAX_FILES_PER_PR = 5;
const MAX_FILE_BYTES = 512 * 1024;

function runCmd(bin, args) {
	return execFileSync(bin, args, {
		encoding: 'utf8',
		maxBuffer: 5 * 1024 * 1024,
	});
}

const runGh = args => runCmd('gh', args).trim();
const runGit = args => runCmd('git', args).trim();

function clip(text, max = 14000) {
	if (!text) return '';
	return text.length > max ? text.slice(0, max) + '\n...[dipotong]' : text;
}

function resolveSafePath(relPath, { forWrite = false } = {}) {
	if (typeof relPath !== 'string' || !relPath.trim()) {
		throw new Error('Path tidak valid.');
	}
	const cleaned = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
	if (path.isAbsolute(cleaned)) {
		throw new Error('Path harus relatif dari root repo.');
	}
	const parts = cleaned.split('/');
	if (parts.includes('..') || parts[0] === '.git' || parts[0] === 'node_modules') {
		throw new Error(`Akses ke path dilarang: ${cleaned}`);
	}
	if (/^\.env(\.|$)/i.test(path.basename(cleaned))) {
		throw new Error(`Akses ke file env dilarang: ${cleaned}`);
	}
	if (forWrite && parts[0] === '.github') {
		throw new Error('Tidak diizinkan mengubah file di dalam .github.');
	}

	const abs = path.resolve(repoRoot, cleaned);
	const rel = path.relative(repoRoot, abs);
	if (rel.startsWith('..') || path.isAbsolute(rel)) {
		throw new Error(`Path keluar dari repo: ${cleaned}`);
	}

	let probe = abs;
	while (!fs.existsSync(probe)) {
		const parent = path.dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}
	if (fs.existsSync(probe)) {
		const realProbe = fs.realpathSync(probe);
		const relReal = path.relative(repoRoot, realProbe);
		if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
			throw new Error(`Symlink keluar dari repo: ${cleaned}`);
		}
	}

	return { abs, rel: rel.replace(/\\/g, '/') };
}

function toolListFiles({ dir = '' } = {}) {
	const args = ['ls-files'];
	if (dir && dir.trim() && dir.trim() !== '.') {
		const { rel } = resolveSafePath(dir);
		args.push('--', rel);
	}
	const files = runCmd('git', args)
		.split('\n')
		.filter(f => f && !/(^|\/)\.env(\.|$)/i.test(f));
	const limit = 200;
	return {
		total: files.length,
		truncated: files.length > limit,
		files: files.slice(0, limit),
	};
}

function toolReadFile({ path: filePath, start_line = 1, end_line = 200 } = {}) {
	const { abs, rel } = resolveSafePath(filePath);
	if (!fs.existsSync(abs)) {
		throw new Error(`File tidak ditemukan: ${rel}`);
	}
	const stat = fs.statSync(abs);
	if (!stat.isFile()) {
		throw new Error(`Target bukan file: ${rel}`);
	}
	if (stat.size > MAX_FILE_BYTES) {
		throw new Error(`File terlalu besar (${stat.size} bytes): ${rel}`);
	}

	const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
	const start = Math.max(1, Number(start_line) || 1);
	const rawEnd = Number(end_line) || start + 199;
	const end = Math.min(lines.length, Math.max(start, Math.min(rawEnd, start + 249)));
	const numbered = lines
		.slice(start - 1, end)
		.map((line, i) => `${start + i}: ${line}`)
		.join('\n');

	return {
		path: rel,
		total_lines: lines.length,
		start_line: start,
		end_line: end,
		content: clip(numbered, 12000),
	};
}

function toolSearchCode({ query } = {}) {
	const q = String(query || '').trim();
	if (q.length < 2) {
		throw new Error('Query minimal 2 karakter.');
	}
	let raw = '';
	try {
		raw = runCmd('git', ['grep', '-n', '-I', '--max-count=5', '-F', '--', q]);
	} catch (err) {
		if (err.status === 1) return { query: q, matches: [] };
		throw err;
	}
	const matches = raw
		.split('\n')
		.filter(line => line && !/(^|\/)\.env(\.|$)/i.test(line.split(':')[0] || ''))
		.slice(0, 40)
		.map(line => clip(line, 240));
	return { query: q, matches };
}

function getBotIdentity() {
	if (!botSlug) {
		throw new Error('BOT_SLUG belum di-set di workflow env.');
	}
	const login = `${botSlug}[bot]`;
	const user = JSON.parse(runGh(['api', `users/${encodeURIComponent(login)}`]));
	return {
		name: login,
		email: `${user.id}+${login}@users.noreply.github.com`,
	};
}

function buildToolDeclarations(allowPr) {
	const decls = [
		{
			name: 'list_files',
			description: 'Lihat daftar file yang tracked di repo.',
			parameters: {
				type: 'OBJECT',
				properties: {
					dir: {
						type: 'STRING',
						description: 'Subfolder relatif (opsional, kosongkan untuk seluruh repo).',
					},
				},
			},
		},
		{
			name: 'read_file',
			description:
				'Baca isi file repo dengan nomor baris. Awalan "N: " hanya untuk referensi dan bukan bagian dari isi file.',
			parameters: {
				type: 'OBJECT',
				properties: {
					path: { type: 'STRING', description: 'Path relatif file di repo.' },
					start_line: { type: 'INTEGER', description: 'Baris awal (mulai dari 1).' },
					end_line: {
						type: 'INTEGER',
						description: 'Baris akhir (maksimal 250 baris per panggilan).',
					},
				},
				required: ['path'],
			},
		},
		{
			name: 'search_code',
			description: 'Cari string literal di seluruh repo menggunakan git grep.',
			parameters: {
				type: 'OBJECT',
				properties: {
					query: { type: 'STRING', description: 'Teks literal yang dicari.' },
				},
				required: ['query'],
			},
		},
	];

	if (allowPr) {
		decls.push({
			name: 'create_pull_request',
			description:
				'Buat branch baru, terapkan edit minimal ke file repo (dilarang .github atau .env), commit sebagai bot, lalu buka PR. Hanya panggil saat user eksplisit meminta PR/perubahan.',
			parameters: {
				type: 'OBJECT',
				properties: {
					title: { type: 'STRING', description: 'Judul PR singkat.' },
					summary: {
						type: 'STRING',
						description: 'Ringkasan singkat perubahan & alasan teknis.',
					},
					branch_suffix: {
						type: 'STRING',
						description: 'Slug pendek huruf kecil/angka/strip.',
					},
					edits: {
						type: 'ARRAY',
						description:
							'Maks 5 edit. find harus cocok persis sekali (tanpa nomor baris). Isi find="" hanya untuk membuat file baru.',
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
		});
	}

	return [{ function_declarations: decls }];
}

function createPrHandler({ issueNumber, allowPr, state }) {
	return function toolCreatePr({ title, summary = '', branch_suffix = 'fix', edits = [] } = {}) {
		if (!allowPr) throw new Error('Mode PR tidak aktif untuk permintaan ini.');
		if (state.prUrl) throw new Error(`PR sudah dibuat di run ini: ${state.prUrl}`);
		if (!Array.isArray(edits) || edits.length === 0) throw new Error('Daftar edits kosong.');
		if (edits.length > MAX_FILES_PER_PR) {
			throw new Error(`Maksimal ${MAX_FILES_PER_PR} edit per PR.`);
		}

		const cleanTitle = String(title || '')
			.trim()
			.slice(0, 100);
		if (!cleanTitle) throw new Error('Judul PR tidak boleh kosong.');

		const staged = new Map();
		const createdFiles = new Set();
		const absMap = new Map();
		let changedCount = 0;

		for (const edit of edits) {
			const { abs, rel } = resolveSafePath(edit?.path, { forWrite: true });
			if (typeof edit.find !== 'string' || typeof edit.replace !== 'string') {
				throw new Error(`find/replace harus string untuk ${rel}.`);
			}

			let current;
			const existed = fs.existsSync(abs);
			if (staged.has(rel)) {
				current = staged.get(rel);
			} else if (existed) {
				const stat = fs.statSync(abs);
				if (!stat.isFile()) throw new Error(`Target bukan file: ${rel}`);
				if (stat.size > MAX_FILE_BYTES) throw new Error(`File terlalu besar: ${rel}`);
				current = fs.readFileSync(abs, 'utf8');
			} else if (edit.find === '') {
				current = '';
				createdFiles.add(rel);
			} else {
				throw new Error(
					`File tidak ditemukan: ${rel}. Isi find="" kalau mau bikin file baru.`
				);
			}

			let updated;
			if (edit.find === '') {
				if (existed && !createdFiles.has(rel)) {
					throw new Error(`File ${rel} sudah ada. Gunakan find spesifik untuk mengedit.`);
				}
				updated = edit.replace;
			} else {
				const firstIdx = current.indexOf(edit.find);
				if (firstIdx === -1) {
					throw new Error(
						`Teks find tidak ditemukan di ${rel}. Baca file ulang agar cocok persis.`
					);
				}
				if (current.indexOf(edit.find, firstIdx + 1) !== -1) {
					throw new Error(
						`Teks find cocok lebih dari sekali di ${rel}. Tambah baris konteks biar unik.`
					);
				}
				updated =
					current.slice(0, firstIdx) +
					edit.replace +
					current.slice(firstIdx + edit.find.length);
			}

			if (updated !== current || createdFiles.has(rel)) changedCount++;
			staged.set(rel, updated);
			absMap.set(rel, abs);
		}

		if (changedCount === 0) {
			throw new Error('Tidak ada perubahan isi file.');
		}

		const baseBranch = event.repository?.default_branch || 'main';
		const prevRef = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
		const prevTarget = prevRef === 'HEAD' ? runGit(['rev-parse', 'HEAD']) : prevRef;
		const slug =
			String(branch_suffix || 'fix')
				.toLowerCase()
				.replace(/[^a-z0-9-]+/g, '-')
				.replace(/^-+|-+$/g, '')
				.slice(0, 28) || 'fix';
		const tag = (process.env.GITHUB_RUN_ID || String(Date.now())).slice(-6);
		const branch = `cel/issue-${issueNumber}-${slug}-${tag}`;

		let branchCreated = false;
		let pushed = false;

		try {
			runGit(['checkout', '-b', branch]);
			branchCreated = true;

			for (const [rel, content] of staged.entries()) {
				const abs = absMap.get(rel);
				fs.mkdirSync(path.dirname(abs), { recursive: true });
				fs.writeFileSync(abs, content, 'utf8');

				if (/\.(js|mjs|cjs)$/i.test(rel)) {
					runCmd('node', ['--check', abs]);
				} else if (/\.json$/i.test(rel)) {
					JSON.parse(content);
				}
			}

			runGit(['add', '--', ...staged.keys()]);
			const stagedStat = runGit(['diff', '--cached', '--stat']);
			if (!stagedStat) {
				throw new Error('Tidak ada diff yang siap di-commit.');
			}

			const bot = getBotIdentity();
			runGit([
				'-c',
				`user.name=${bot.name}`,
				'-c',
				`user.email=${bot.email}`,
				'commit',
				'-m',
				cleanTitle,
			]);

			runGit(['push', '-u', 'origin', branch]);
			pushed = true;

			const body = [
				'<!-- celestia-bot -->',
				summary.trim() || cleanTitle,
				'',
				`Closes #${issueNumber}`,
				'',
				`<sub>${state.model} · cel-agent</sub>`,
			].join('\n');

			const prUrl = runGh([
				'pr',
				'create',
				'--repo',
				repo,
				'--base',
				baseBranch,
				'--head',
				branch,
				'--title',
				cleanTitle,
				'--body',
				body,
			]);
			state.prUrl = prUrl;

			return { ok: true, branch, pr_url: prUrl, files: [...staged.keys()] };
		} catch (err) {
			if (!pushed && branchCreated) {
				try {
					runGit(['reset', '--hard']);
					for (const rel of createdFiles) {
						const abs = absMap.get(rel);
						if (abs) fs.rmSync(abs, { force: true });
					}
					runGit(['checkout', prevTarget]);
					runGit(['branch', '-D', branch]);
				} catch (cleanupErr) {
					console.error('Gagal rollback branch:', cleanupErr.message);
				}
			}
			throw new Error(
				pushed
					? `Branch ${branch} sudah ter-push, tapi gagal bikin PR: ${err.message}`
					: err.message
			);
		}
	};
}

async function requestGemini(model, contents, tools) {
	const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
	const payload = {
		system_instruction: { parts: [{ text: systemPrompt }] },
		contents,
	};
	if (tools) payload.tools = tools;

	const res = await fetch(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-goog-api-key': apiKey,
		},
		body: JSON.stringify(payload),
	});

	const raw = await res.text();
	if (res.ok) {
		return { ok: true, data: JSON.parse(raw) };
	}

	const retryable = [404, 429, 500, 503].includes(res.status);
	return { ok: false, retryable, error: `${model} (${res.status}): ${raw.slice(0, 300)}` };
}

async function runAgent(userContent, { issueNumber, allowPr }) {
	const state = { prUrl: '', model: '' };
	const toolDecls = buildToolDeclarations(allowPr);
	const handleCreatePr = createPrHandler({ issueNumber, allowPr, state });

	function executeTool(name, args) {
		if (name === 'list_files') return toolListFiles(args);
		if (name === 'read_file') return toolReadFile(args);
		if (name === 'search_code') return toolSearchCode(args);
		if (name === 'create_pull_request') return handleCreatePr(args);
		throw new Error(`Tool tidak dikenal: ${name}`);
	}

	let lastError = '';
	for (const model of models) {
		const contents = [{ role: 'user', parts: [{ text: userContent }] }];
		state.model = model;
		let switchModel = false;

		for (let step = 0; step < MAX_STEPS; step++) {
			const tools = step < MAX_STEPS - 1 ? toolDecls : null;
			const resp = await requestGemini(model, contents, tools);

			if (!resp.ok) {
				lastError = resp.error;
				if (resp.retryable && !state.prUrl) {
					console.error(`${model} failed, rotating...`);
					switchModel = true;
					break;
				}
				if (state.prUrl) {
					return { model, text: `PR sudah dibuka: ${state.prUrl}`, prUrl: state.prUrl };
				}
				throw new Error(resp.error);
			}

			const candidateContent = resp.data.candidates?.[0]?.content;
			const parts = candidateContent?.parts || [];
			const toolCalls = parts.map(p => p.functionCall || p.function_call).filter(Boolean);
			const text = parts
				.filter(p => p.text && !p.thought)
				.map(p => p.text)
				.join('')
				.trim();

			if (toolCalls.length === 0) {
				if (text) return { model, text, prUrl: state.prUrl };
				if (state.prUrl)
					return { model, text: `PR sudah dibuka: ${state.prUrl}`, prUrl: state.prUrl };
				lastError = `${model}: empty respon`;
				switchModel = true;
				break;
			}

			contents.push(candidateContent);
			const responseParts = toolCalls.map(fc => {
				console.log(`tool: ${fc.name} ${JSON.stringify(fc.args || {}).slice(0, 160)}`);
				try {
					const result = executeTool(fc.name, fc.args || {});
					return { function_response: { name: fc.name, response: { result } } };
				} catch (err) {
					console.error(`tool error (${fc.name}):`, err.message);
					return {
						function_response: { name: fc.name, response: { error: err.message } },
					};
				}
			});
			contents.push({ role: 'user', parts: responseParts });
		}

		if (state.prUrl) {
			return { model, text: `PR sudah dibuka: ${state.prUrl}`, prUrl: state.prUrl };
		}
		if (!switchModel) {
			lastError = `${model}: melewati batas langkah tool (${MAX_STEPS}).`;
		}
	}

	throw new Error(`All model error: ${lastError}`);
}

async function main() {
	let number = null;
	let isPr = false;
	let task = '';

	if (eventName === 'pull_request') {
		number = event.pull_request.number;
		isPr = true;
		task =
			'Review PR ini secara ringkas: potensi bug, performa/memori, dan saran perbaikan konkret.';
	} else if (eventName === 'issue_comment') {
		const body = (event.comment.body || '').trim();
		if (!/(?:^|\s)@cel(?:estia)?\b/i.test(body)) {
			console.log('Bukan mention @cel/@celestia, skip.');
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

	let context = '';
	if (isPr) {
		const prInfo = runGh([
			'pr',
			'view',
			String(number),
			'--repo',
			repo,
			'--json',
			'title,body,author,files,comments',
		]);
		let prDiff = '';
		try {
			prDiff = clip(runGh(['pr', 'diff', String(number), '--repo', repo]));
		} catch {
			prDiff = '(diff terlalu besar atau gagal diambil)';
		}
		context = `PR #${number}\nInfo: ${clip(prInfo, 8000)}\n\nDiff:\n${prDiff}`;
	} else {
		const issueInfo = runGh([
			'issue',
			'view',
			String(number),
			'--repo',
			repo,
			'--json',
			'title,body,author,comments',
		]);
		context = `Issue #${number}\nInfo: ${clip(issueInfo, 10000)}`;
	}

	const modeNote = allowPr
		? 'Mode PR aktif: kamu boleh memanggil create_pull_request kalau perubahannya sudah jelas.'
		: 'Mode baca saja: jangan menjanjikan sudah mengedit/membuka PR.';

	const userContent = `${context}\n\n${modeNote}\n\nPermintaan terbaru:\n${task}`;
	const { model, text, prUrl } = await runAgent(userContent, { issueNumber: number, allowPr });

	const prLine = prUrl && !text.includes(prUrl) ? `\n\nPR: ${prUrl}` : '';
	const reply = `<!-- celestia-bot -->\n${text}${prLine}\n\n<sub>${model} · cel-agent</sub>`;
	const targetCmd = isPr
		? ['pr', 'comment', String(number)]
		: ['issue', 'comment', String(number)];
	runGh([...targetCmd, '--repo', repo, '--body', reply]);
	console.log(
		`Komentar terkirim ke #${number} memakai ${model}${prUrl ? ` (PR: ${prUrl})` : ''}`
	);
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
