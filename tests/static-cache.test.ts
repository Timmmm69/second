import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildApp } from "../server/app.js";

test("fingerprinted assets are immutable, HTML revalidates, and API stays private", async () => {
  const originalCwd = process.cwd();
  const root = await mkdtemp(path.join(os.tmpdir(), "luchok-static-"));
  const hashed = ["index-Ab12cd34.js", "index-Ab12cd34.css", "luchok-brand-Bg4r4QfG.webp", "search-knit-MmNOU7KQ.webp"];
  const unversioned = ["plain.js", "plain.css", "luchok-brand.webp", "sale-december.webp"];
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await mkdir(path.join(root, "dist", "assets"), { recursive: true });
    await writeFile(path.join(root, "dist", "index.html"), "<!doctype html><title>Mini App</title>");
    for (const name of [...hashed, ...unversioned])
      await writeFile(path.join(root, "dist", "assets", name), "asset");
    process.chdir(root);
    app = await buildApp();

    for (const url of ["/", "/index.html", "/deep/catalog/route"]) {
      const response: { statusCode: number; body: string; headers: Record<string, unknown> } = await app.inject(url);
      assert.equal(response.statusCode, 200, url + ": " + response.body);
      assert.match(response.body, /Mini App/);
      assert.equal(response.headers["cache-control"], "no-cache");
    }
    for (const name of [...hashed, ...unversioned]) {
      const response: { statusCode: number; body: string; headers: Record<string, unknown> } = await app.inject("/assets/" + name);
      assert.equal(response.statusCode, 200, response.body);
      if (hashed.includes(name)) assert.equal(response.headers["cache-control"], "public, max-age=31536000, immutable", name);
      else assert.doesNotMatch(String(response.headers["cache-control"]), /immutable/, name);
    }
    const api = await app.inject("/api/auth/me");
    assert.equal(api.statusCode, 200, api.body);
    assert.equal(api.headers["cache-control"], "no-store");
  } finally {
    if (app) await app.close();
    process.chdir(originalCwd);
    await rm(root, { recursive: true, force: true });
  }
});
