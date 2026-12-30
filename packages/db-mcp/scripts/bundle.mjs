#!/usr/bin/env node
// Builds dist/wheres-my-db.mcpb in the project folder: one file that installs
// the server in Claude Desktop with a double-click. It is a zip of the server,
// the packages it needs and a manifest (https://github.com/modelcontextprotocol/mcpb).
// Run with: npm run bundle

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(pkg, "../..");
const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
const SERVER = "packages/db-mcp";
const REPO = "https://github.com/dewalt-1/wheres-my-db";
const stage = mkdtempSync(join(tmpdir(), "wheres-my-db-"));

try {
  // The server, compiled straight into the bundle. Same folders as in the project.
  execFileSync("npx", ["tsc", "-p", "tsconfig.json", "--outDir", join(stage, SERVER, "dist"), "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"], { cwd: pkg, stdio: "inherit" });
  cpSync(join(pkg, "data"), join(stage, SERVER, "data"), { recursive: true });
  cpSync(join(pkg, "package.json"), join(stage, SERVER, "package.json"));
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));

  // Only the packages the server needs to run, without their type and source-map files.
  const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const needed = Object.keys(packages).filter((dir) => {
    const { dev, devOptional, link } = packages[dir];
    return dir.includes("node_modules/") && !dev && !devOptional && !link && existsSync(join(root, dir));
  });
  const unneeded = /\.(map|md|markdown|d\.[cm]?ts|[cm]?ts)$/;
  for (const dir of needed) {
    const from = join(root, dir);
    cpSync(from, join(stage, dir), {
      recursive: true,
      filter: (file) => (file === from || basename(file) !== "node_modules") && !unneeded.test(file),
    });
  }

  // Start the copy, without any settings of this computer, and ask for its tools.
  const client = new Client({ name: "bundle-check", version });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(stage, SERVER, "dist/index.js")],
      env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: stage },
      cwd: stage,
      stderr: "ignore",
    }),
  );
  const { tools } = await client.listTools();
  await client.close();

  const manifest = {
    manifest_version: "0.3",
    name: "wheres-my-db",
    display_name: "Where's My DB?",
    version,
    description: "How late is my German train really? Live delays, the trains ahead of yours, and the chance of making your change.",
    author: { name: "dewalt-1", url: "https://github.com/dewalt-1" },
    repository: { type: "git", url: `${REPO}.git` },
    homepage: REPO,
    support: `${REPO}/issues`,
    license: "MIT",
    privacy_policies: ["https://transitous.org/privacy/"],
    server: {
      type: "node",
      entry_point: `${SERVER}/dist/index.js`,
      mcp_config: {
        command: "node",
        args: [`\${__dirname}/${SERVER}/dist/index.js`],
        env: { DB_CLIENT_ID: "${user_config.db_client_id}", DB_API_KEY: "${user_config.db_api_key}" },
      },
    },
    // Shown in the install window: the first sentence, without the examples.
    tools: tools.map((t) => ({ name: t.name, description: t.description.replace(/ \([^)]*\)/g, "").split(/[.:] |, e\.g/)[0] })),
    user_config: {
      db_client_id: {
        type: "string",
        title: "DB Client ID (optional)",
        description: "Leave empty to use the app without a key. With a free key from DB you also see DB's own reasons for a delay.",
        required: false,
      },
      db_api_key: { type: "string", title: "DB API Key (optional)", description: "DB calls this the Client Secret. It belongs to the Client ID above.", sensitive: true, required: false },
    },
    compatibility: { platforms: ["darwin", "win32", "linux"], runtimes: { node: ">=20" } },
  };
  writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const out = join(root, "dist", "wheres-my-db.mcpb");
  mkdirSync(dirname(out), { recursive: true });
  rmSync(out, { force: true });
  execFileSync("zip", ["-q", "-r", "-X", out, "."], { cwd: stage });
  console.log(`${relative(process.cwd(), out)}: version ${version}, ${tools.length} tools, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
