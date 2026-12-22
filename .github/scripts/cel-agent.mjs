import fs from "node:fs";
import { execFileSync } from "node:child_process";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("GEMINI_API_KEY belum di-set di GitHub Secrets.");
  process.exit(1);
}

const eventPath = process.env.GITHUB_EVENT_PATH;
const eventName = process.env.GITHUB_EVENT_NAME;
const repo = process.env.GITHUB_REPOSITORY;
const event = JSON.parse(fs.readFileSync(eventPath, "utf8"));

const defaultPrompt =
  "Kamu adalah Celestia, asisten debugging JavaScript/Node.js di repo GitHub nino. " +
  "Jawab ringkas, santai tapi tajam secara teknis dalam bahasa Indonesia. " +
  "Fokus ke akar masalah, bagian kode relevan, dan langkah perbaikan yang langsung bisa dicoba.";
const systemPrompt = process.env.CELESTIA_PROMPT?.trim() || defaultPrompt;

const models = (process.env.GEMINI_MODELS || "gemini-2.5-flash-lite")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

function runGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024,
  }).trim();
}

function clip(text, max = 14000) {
  if (!text) return "";
  return text.length > max ? text.slice(0, max) + "\n...[dipotong]" : text;
}

async function callGemini(userContent) {
  let lastError = "";
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userContent }] }],
      }),
    });

    const raw = await res.text();
    if (res.ok) {
      const data = JSON.parse(raw);
      const text = data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("")
        .trim();
      if (text) return { model, text };
      lastError = `${model}: respons kosong`;
      continue;
    }

    lastError = `${model} (${res.status}): ${raw.slice(0, 300)}`;
    if ([404, 429, 500, 503].includes(res.status)) {
      console.error(`${model} gagal (${res.status}), rotasi ke model berikutnya...`);
      continue;
    }
    throw new Error(lastError);
  }
  throw new Error(`Semua model gagal: ${lastError}`);
}

async function main() {
  let number = null;
  let isPr = false;
  let task = "";

  if (eventName === "pull_request") {
    number = event.pull_request.number;
    isPr = true;
    task = "Review PR ini secara ringkas: potensi bug, performa/memori, dan saran perbaikan konkret.";
  } else if (eventName === "issue_comment") {
    const body = (event.comment.body || "").trim();
    if (!/(?:^|\s)@cel(?:estia)?\b/i.test(body)) {
      console.log("Bukan mention @cel/@celestia, skip.");
      return;
    }
    number = event.issue.number;
    isPr = Boolean(event.issue.pull_request);
    task = body;
  } else {
    return;
  }

  let context = "";
  if (isPr) {
    const prInfo = runGh(["pr", "view", String(number), "--repo", repo, "--json", "title,body,author,files"]);
    let prDiff = "";
    try {
      prDiff = clip(runGh(["pr", "diff", String(number), "--repo", repo]));
    } catch {
      prDiff = "(diff terlalu besar atau gagal diambil)";
    }
    context = `PR #${number}\nInfo: ${prInfo}\n\nDiff:\n${prDiff}`;
  } else {
    const issueInfo = runGh(["issue", "view", String(number), "--repo", repo, "--json", "title,body,author,comments"]);
    context = `Issue #${number}\nInfo: ${clip(issueInfo, 12000)}`;
  }

  const userContent = `${context}\n\nPermintaan terbaru:\n${task}`;
  const { model, text } = await callGemini(userContent);

  const reply = `<!-- celestia-bot -->\n${text}\n\n<sub>${model} · cel-agent</sub>`;
  const targetCmd = isPr ? ["pr", "comment", String(number)] : ["issue", "comment", String(number)];
  runGh([...targetCmd, "--repo", repo, "--body", reply]);
  console.log(`Komentar terkirim ke #${number} memakai ${model}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
