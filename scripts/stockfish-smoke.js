import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const require = createRequire(import.meta.url);
const stockfishPackage = require("stockfish");
const enginePath = stockfishPackage.findEngine("lite-single");

const child = spawn(process.execPath, [enginePath], {
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
let stderr = "";
let searching = false;
let settled = false;
let timeout;

function finish(error, bestMove) {
  if (settled) return;
  settled = true;
  clearTimeout(timeout);
  child.kill();

  if (error) {
    console.error(error.message);
    if (stderr.trim()) console.error(stderr.trim());
    process.exitCode = 1;
    return;
  }

  console.log(`Stockfish UCI smoke test passed. bestmove ${bestMove}`);
}

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || "";

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || settled) continue;

    if (line === "uciok") {
      child.stdin.write("isready\n");
    } else if (line === "readyok" && !searching) {
      searching = true;
      child.stdin.write("position startpos\n");
      child.stdin.write("go depth 1\n");
    } else {
      const match = line.match(/^bestmove\s+([a-h][1-8][a-h][1-8][qrbn]?)$/);
      if (match) finish(null, match[1]);
    }
  }
});

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr = (stderr + chunk).slice(-3000);
});
child.once("error", (error) => finish(error));
child.once("exit", (code, signal) => {
  if (!settled) finish(new Error(`Stockfish exited before bestmove (code=${code}, signal=${signal || "none"}).`));
});
child.stdin.on("error", (error) => finish(error));

timeout = setTimeout(() => finish(new Error("Stockfish UCI smoke test timed out after 25 seconds.")), 25000);
child.stdin.write("uci\n");
