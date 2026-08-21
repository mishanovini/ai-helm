/**
 * Provider health + model-registry check
 *
 * Answers three questions in one run:
 *   1. Is each API key still valid?
 *   2. What models does that key actually have access to right now?
 *   3. Does every hardcoded defaultModelId in shared/model-aliases.ts still
 *      exist at the provider — and would discovery pick something newer?
 *
 * Usage (any of these key sources work; first match wins per provider):
 *   GEMINI_API_KEY / DEMO_GEMINI_KEY / DISCOVERY_GEMINI_KEY
 *   OPENAI_API_KEY / DEMO_OPENAI_KEY / DISCOVERY_OPENAI_KEY
 *   ANTHROPIC_API_KEY / DEMO_ANTHROPIC_KEY / DISCOVERY_ANTHROPIC_KEY
 *
 *   npx tsx scripts/check-providers.ts
 *
 * Reads keys from the environment only. It never writes them anywhere and
 * prints them masked.
 */

import "dotenv/config";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { getModelFamilies } from "../shared/model-aliases";
import { getAnalysisModels } from "../shared/model-selection";

type Provider = "gemini" | "openai" | "anthropic";

const key = (p: Provider): string =>
  process.env[`${p.toUpperCase()}_API_KEY`] ||
  process.env[`DEMO_${p.toUpperCase()}_KEY`] ||
  process.env[`DISCOVERY_${p.toUpperCase()}_KEY`] ||
  "";

const mask = (k: string) => (k.length < 9 ? "••••" : `${k.slice(0, 4)}••••${k.slice(-4)}`);

async function listGemini(k: string): Promise<string[]> {
  const ai = new GoogleGenAI({ apiKey: k });
  const out: string[] = [];
  for await (const m of await ai.models.list({ config: { pageSize: 100 } })) {
    if (m.name) out.push(m.name.startsWith("models/") ? m.name.slice(7) : m.name);
  }
  return out;
}

async function listOpenAI(k: string): Promise<string[]> {
  const openai = new OpenAI({ apiKey: k });
  const out: string[] = [];
  for await (const m of await openai.models.list()) out.push(m.id);
  return out;
}

async function listAnthropic(k: string): Promise<string[]> {
  const anthropic = new Anthropic({ apiKey: k });
  const res = await anthropic.models.list({ limit: 100 });
  return res.data.map((m) => m.id);
}

const LISTERS: Record<Provider, (k: string) => Promise<string[]>> = {
  gemini: listGemini,
  openai: listOpenAI,
  anthropic: listAnthropic,
};

function extractVersion(id: string): number {
  // Mirror of server/model-discovery.ts — date suffixes stripped first.
  const base = id.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{8}$/, "");
  const m = base.match(/(\d+)[-.](\d+)/);
  if (m) return parseFloat(`${m[1]}.${m[2]}`);
  const s = base.match(/(\d+)/);
  return s ? parseInt(s[1], 10) : 0;
}

async function main() {
  const live: Partial<Record<Provider, string[]>> = {};
  let anyKey = false;
  let problems = 0;

  console.log("\n=== API keys ===");
  for (const p of ["gemini", "openai", "anthropic"] as Provider[]) {
    const k = key(p);
    if (!k) {
      console.log(`  ${p.padEnd(10)} NO KEY FOUND in environment`);
      continue;
    }
    anyKey = true;
    process.stdout.write(`  ${p.padEnd(10)} ${mask(k)}  `);
    try {
      const models = await LISTERS[p](k);
      live[p] = models;
      console.log(`OK — ${models.length} models accessible`);
    } catch (err: any) {
      problems++;
      console.log(`FAILED — ${err?.status ?? ""} ${err?.message ?? err}`);
    }
  }

  if (!anyKey) {
    console.log("\nNo keys in the environment. If your keys live in the browser, open the");
    console.log("app and run this in the DevTools console:");
    console.log("    JSON.parse(localStorage.getItem('ai_api_keys'))");
    console.log("If they are demo keys, they come from DEMO_<PROVIDER>_KEY in the");
    console.log("environment, or from .demo-keys.json (encrypted with ENCRYPTION_KEY)");
    console.log("in the project root. The admin console shows them masked at");
    console.log("/api/admin/demo-keys.");
    process.exit(1);
  }

  console.log("\n=== Registry defaults vs. what the provider actually serves ===");
  for (const f of getModelFamilies()) {
    const models = live[f.provider];
    if (!models) {
      console.log(`  ${f.alias.padEnd(20)} ${f.defaultModelId.padEnd(28)} SKIPPED (no working key)`);
      continue;
    }
    const exists = models.includes(f.defaultModelId);
    const matches = models.filter((id) => f.idPattern.test(id));
    const best = matches
      .slice()
      .sort((a, b) => extractVersion(b) - extractVersion(a) || a.length - b.length)[0];

    let verdict: string;
    if (!exists) {
      problems++;
      verdict = `MISSING at provider${best ? ` — discovery would pick ${best}` : " — AND NOTHING MATCHES ITS PATTERN"}`;
    } else if (best && best !== f.defaultModelId) {
      verdict = `ok — newer available: ${best}`;
    } else {
      verdict = "ok — current";
    }
    console.log(`  ${f.alias.padEnd(20)} ${f.defaultModelId.padEnd(28)} ${verdict}`);
    if (matches.length === 0) problems++;
  }

  console.log("\n=== Analysis-role models (fast, non-reasoning — one per provider) ===");
  for (const m of getAnalysisModels({ gemini: true, openai: true, anthropic: true })) {
    const models = live[m.provider];
    if (!models) {
      console.log(`  ${m.provider.padEnd(10)} ${m.model.padEnd(28)} SKIPPED (no working key)`);
      continue;
    }
    const exists = models.includes(m.model);
    if (!exists) problems++;
    console.log(`  ${m.provider.padEnd(10)} ${m.model.padEnd(28)} ${exists ? "ok" : "MISSING at provider — analysis will fail over to the next provider"}`);
  }

  console.log(
    problems === 0
      ? "\nAll keys valid and every registry default exists at its provider.\n"
      : `\n${problems} problem(s) found — see MISSING / FAILED lines above.\n`,
  );
  process.exit(problems === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("check-providers failed:", err);
  process.exit(1);
});
