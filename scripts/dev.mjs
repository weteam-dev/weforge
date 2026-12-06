import { spawn } from "node:child_process";
import { constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const web = join(root, "apps", "web");
const envFile = join(root, "infra", "dev", ".env");
const children = new Map();
let stopping = false;
let buildDir;

function start(command, args, cwd = root) {
  const child = spawn(command, args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      children.delete(child);
      if (stopping || code === 0) resolve();
      else reject(new Error(`${command} exited with ${signal ?? code}`));
    });
  });
  children.set(child, closed);
  return closed;
}

function stopChildren() {
  stopping = true;
  for (const child of children.keys()) child.kill();
}

for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    process.exitCode = exitCode;
    stopChildren();
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--external-db"))
    throw new Error("Usage: npm run dev -- [--external-db]");

  try {
    copyFileSync(envFile + ".example", envFile, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  process.loadEnvFile(envFile);
  const requireWeb = createRequire(join(web, "package.json"));
  const vite = join(
    dirname(requireWeb.resolve("vite/package.json")),
    "bin",
    "vite.js",
  );

  if (!args.includes("--external-db")) {
    await start("docker", [
      "compose",
      "--env-file",
      envFile,
      "-f",
      "infra/dev/compose.yaml",
      "up",
      "-d",
      "--wait",
    ]);
    if (stopping) return;
  }

  // Launch the compiled Runner directly so shutdown reaches the process that owns the port.
  buildDir = mkdtempSync(join(tmpdir(), "weforge-dev-"));
  const runner = join(
    buildDir,
    process.platform === "win32" ? "runner.exe" : "runner",
  );
  await start(
    "go",
    ["build", "-o", runner, "."],
    join(root, "services", "runner"),
  );
  if (stopping) return;
  await Promise.race([
    start(runner, []),
    start(process.execPath, ["apps/server/src/index.ts"]),
    start(process.execPath, [vite], web),
  ]);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode ||= 1;
} finally {
  stopChildren();
  const timeout = setTimeout(() => {
    for (const child of children.keys()) child.kill("SIGKILL");
  }, 2000);
  timeout.unref();
  await Promise.allSettled(children.values());
  clearTimeout(timeout);
  if (buildDir)
    rmSync(buildDir, { recursive: true, force: true, maxRetries: 5 });
}
