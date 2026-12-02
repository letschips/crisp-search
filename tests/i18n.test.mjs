// 界面语言跟随 Obsidian：中文（含繁体）显示中文，其他语言显示英文。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(path.join(tmpdir(), "crisp-search-i18n-"));

async function load(language) {
  const stub = path.join(outDir, `obsidian-${language ?? "none"}.mjs`);
  writeFileSync(stub, language === undefined ? "export {};\n" : `export const getLanguage = () => ${JSON.stringify(language)};\n`);
  const entry = path.join(outDir, `entry-${language ?? "none"}.ts`);
  writeFileSync(
    entry,
    [
      `export { SCOPES, FILTER_KINDS } from ${JSON.stringify(path.join(root, "src/filters.ts"))};`,
      `export { SORT_ORDERS } from ${JSON.stringify(path.join(root, "src/sort.ts"))};`,
    ].join("\n"),
  );
  const outfile = path.join(outDir, `out-${language ?? "none"}.mjs`);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "error",
    alias: { obsidian: stub },
  });
  return import(pathToFileURL(outfile).href);
}

test("Obsidian 为英文时，界面文字显示英文", async () => {
  const api = await load("en");
  assert.deepEqual(api.SCOPES.map((s) => s[1]), ["All", "Notes", "Content", "Commands", "Attachments"]);
  assert.equal(api.SORT_ORDERS.recent, "Relevance + recently modified");
  assert.equal(api.FILTER_KINDS[1].label, "Folder");
});

test("Obsidian 为简体或繁体中文时，保持中文", async () => {
  for (const language of ["zh", "zh-TW"]) {
    const api = await load(language);
    assert.deepEqual(api.SCOPES.map((s) => s[1]), ["全部", "笔记", "正文", "命令", "附件"]);
    assert.equal(api.SORT_ORDERS.name, "名称");
  }
});

test("其他语言（如日语）回落到英文", async () => {
  const api = await load("ja");
  assert.equal(api.SCOPES[0][1], "All");
});

test("读不到语言时保持中文", async () => {
  const api = await load(undefined);
  assert.equal(api.SCOPES[0][1], "全部");
});
