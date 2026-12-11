import express from "express";
import cors from "cors";
import { Chess } from "chess.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const require = createRequire(import.meta.url);
const stockfishPackage = require("stockfish");
const STOCKFISH_ENGINE_PATH = stockfishPackage.findEngine("lite-single");

const PORT = process.env.PORT || 3000;
const STOCKFISH_DEPTH = 10;

// ---------------------------------------------------------------------------
// Game state (one shared game, kept in memory; resets if Render restarts)
// ---------------------------------------------------------------------------
let game = new Chess();
let mode = "player"; // player | spectator | clash
let lastMove = null;
let engineThinking = false;
let engineTurnPromise = null;
let activeStockfishProcess = null;
let stockfishGeneration = 0;

const MAX_CHAT_MESSAGES = 250;
const chatMessages = [];
let nextChatMessageId = 1;

const CLAUDE_COLOR = "b";

function stockfishColorForMode(currentMode = mode) {
  if (currentMode === "spectator") return "b";
  if (currentMode === "clash") return "w";
  return null;
}

function sideName(color) {
  if (mode === "clash") return color === "w" ? "Stockfish" : "Claude";
  if (mode === "spectator") return color === "w" ? "You" : "Stockfish";
  return color === "w" ? "You" : "Claude";
}

function status() {
  if (game.isCheckmate()) {
    return game.turn() === "w" ? "Black wins by checkmate" : "White wins by checkmate";
  }
  if (game.isStalemate()) return "Draw by stalemate";
  if (game.isInsufficientMaterial()) return "Draw by insufficient material";
  if (game.isThreefoldRepetition()) return "Draw by repetition";
  if (game.isDraw()) return "Draw";
  return null;
}

function canonicalBoard() {
  const kings = { w: 0, b: 0 };
  const board = game.board().map((row) => row.map((piece) => {
    if (!piece) return null;
    if (piece.type === "k") kings[piece.color] += 1;
    return { type: piece.type, color: piece.color };
  }));

  if (kings.w !== 1 || kings.b !== 1) {
    throw new Error(`Invalid server board: expected one king per colour, found White=${kings.w}, Black=${kings.b}.`);
  }
  return board;
}

function snapshot() {
  return {
    fen: game.fen(),
    board: canonicalBoard(),
    turn: game.turn(),
    check: game.inCheck(),
    gameOver: game.isGameOver(),
    result: status(),
    mode,
    engineThinking,
    lastMove,
    history: game.history(),
    pgn: game.pgn(),
    legalMoves: game.moves({ verbose: true }).map((m) => ({
      from: m.from,
      to: m.to,
      san: m.san,
      promotion: m.promotion || null,
    })),
  };
}

function record(move) {
  lastMove = { from: move.from, to: move.to, san: move.san, color: move.color };
}

function findLegalMove(input) {
  if (typeof input !== "string" || !input.trim()) return null;
  const raw = input.trim();
  const uci = raw.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
  const legal = game.moves({ verbose: true });

  if (uci) {
    const from = uci[1].toLowerCase();
    const to = uci[2].toLowerCase();
    const promotion = (uci[3] || "").toLowerCase();
    return legal.find((m) =>
      m.from === from &&
      m.to === to &&
      (m.promotion || "") === promotion
    ) || null;
  }

  return legal.find((m) => m.san === raw) || null;
}

function applyLegalMove(move) {
  const payload = { from: move.from, to: move.to };
  if (move.promotion) payload.promotion = move.promotion;
  return game.move(payload);
}

function stockfishBestMove(fen) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let lineBuffer = "";
    let stderrBuffer = "";
    let searchStarted = false;
    let timeout;

    const finish = (error, move) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (activeStockfishProcess === child) activeStockfishProcess = null;

      if (error) {
        try { child?.kill(); } catch {}
        reject(error);
      } else {
        try { child?.kill(); } catch {}
        resolve(move);
      }
    };

    try {
      // Run the UCI engine as a child process on this Node.js server.
      // Stockfish resolves its matching WASM file beside the engine script.
      child = spawn(process.execPath, [STOCKFISH_ENGINE_PATH], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      activeStockfishProcess = child;

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        lineBuffer += chunk;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || "";

        for (const rawLine of lines) {
          const output = rawLine.trim();
          if (!output || settled) continue;

          if (output === "uciok") {
            child.stdin.write("isready\n");
            continue;
          }

          if (output === "readyok" && !searchStarted) {
            searchStarted = true;
            child.stdin.write(`position fen ${fen}\n`);
            child.stdin.write(`go depth ${STOCKFISH_DEPTH}\n`);
            continue;
          }

          const match = output.match(/^bestmove\s+(\S+)/);
          if (match) {
            finish(null, match[1]);
            return;
          }
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrBuffer = (stderrBuffer + chunk).slice(-3000);
      });

      child.once("error", (error) => {
        finish(new Error(`Could not start the Stockfish process: ${error.message}`));
      });

      child.once("exit", (code, signal) => {
        if (!settled) {
          const details = stderrBuffer.trim();
          finish(new Error(
            `Stockfish exited before returning a move (code=${code}, signal=${signal || "none"}).${details ? ` Engine output: ${details}` : ""}`
          ));
        }
      });

      child.stdin.on("error", (error) => {
        finish(new Error(`Stockfish input pipe failed: ${error.message}`));
      });

      timeout = setTimeout(() => {
        const details = stderrBuffer.trim();
        finish(new Error(
          `Stockfish did not return a move within 25 seconds.${details ? ` Engine output: ${details}` : ""}`
        ));
      }, 25000);

      child.stdin.write("uci\n");
    } catch (error) {
      finish(error);
    }
  });
}

function cancelStockfishTurn() {
  // Invalidate the old result before killing its process, preventing stale
  // engine output from being applied after a new game or mode switch.
  stockfishGeneration += 1;
  const child = activeStockfishProcess;
  activeStockfishProcess = null;
  engineThinking = false;
  engineTurnPromise = null;
  if (child && child.exitCode === null) {
    try { child.kill(); } catch {}
  }
}

async function playStockfishTurn() {
  if (engineTurnPromise) return engineTurnPromise;

  const engineColor = stockfishColorForMode();
  if (!engineColor || game.turn() !== engineColor || game.isGameOver()) return null;

  const positionFen = game.fen();
  const positionMode = mode;
  const generation = stockfishGeneration;
  engineThinking = true;

  const task = (async () => {
    const uci = await stockfishBestMove(positionFen);
    if (generation !== stockfishGeneration ||
        game.fen() !== positionFen ||
        mode !== positionMode ||
        game.turn() !== engineColor) {
      throw new Error("The Stockfish turn was cancelled because the game changed.");
    }

    const match = String(uci).match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
    if (!match || match[1].toLowerCase() === "0000") {
      throw new Error(`Stockfish returned an invalid UCI move: ${uci}`);
    }

    const from = match[1].toLowerCase();
    const to = match[2].toLowerCase();
    const promotion = (match[3] || "").toLowerCase();
    const candidate = game.moves({ verbose: true }).find((move) =>
      move.from === from &&
      move.to === to &&
      (move.promotion || "") === promotion
    );
    if (!candidate) {
      throw new Error(`Stockfish returned a move that is illegal in the current position: ${uci}`);
    }

    const move = applyLegalMove(candidate);
    record(move);
    return move;
  })();

  engineTurnPromise = task;
  try {
    return await task;
  } finally {
    if (generation === stockfishGeneration) {
      engineThinking = false;
      engineTurnPromise = null;
      activeStockfishProcess = null;
    }
  }
}

function newGame() {
  game = new Chess();
  lastMove = null;
}

function addChatMessage(message, kind = "roast") {
  const clean = typeof message === "string" ? message.trim() : "";
  if (!clean || clean.length > 1000) {
    throw new Error("Messages must contain 1 to 1000 characters.");
  }

  const entry = {
    id: nextChatMessageId++,
    author: "ChatGPT",
    kind: kind === "commentary" ? "commentary" : "roast",
    message: clean,
    createdAt: new Date().toISOString(),
  };

  chatMessages.push(entry);
  if (chatMessages.length > MAX_CHAT_MESSAGES) chatMessages.shift();
  return entry;
}

// ---------------------------------------------------------------------------
// MCP server (built per request; the transport is stateless)
// ---------------------------------------------------------------------------
const text = (t, isError = false) => ({
  content: [{ type: "text", text: t }],
  ...(isError ? { isError: true } : {}),
});

function describeBoard() {
  const s = snapshot();
  const lines = [
    game.ascii(),
    "",
    `FEN: ${s.fen}`,
    `Side to move: ${sideName(s.turn)}`,
    `Mode: ${mode}`,
    `Moves so far: ${s.history.length ? s.history.join(" ") : "(none)"}`,
  ];
  if (s.check) lines.push("The side to move is in check.");
  if (s.gameOver) lines.push(`GAME OVER: ${s.result}`);
  return lines.join("\n");
}

function buildMcpServer() {
  const server = new McpServer({ name: "chess-board", version: "1.0.0" });

  server.tool(
    "get_board",
    "Read the live chess board: ASCII diagram, FEN, whose turn it is, and the move list. Always call this before choosing a move; never rely on memory of the position.",
    {},
    async () => text(describeBoard())
  );

  server.tool(
    "legal_moves",
    "List every legal move in the current position in SAN notation (for example e5, Nf6, O-O, exd5). Only moves from this list can be played.",
    {},
    async () => {
      const moves = game.moves();
      return text(moves.length ? moves.join(", ") : "No legal moves (the game is over).");
    }
  );

  server.tool(
    "get_history",
    "Get the full game so far as PGN.",
    {},
    async () => text(game.pgn() || "(no moves yet)")
  );

  server.tool(
    "post_message",
    "Post a ChatGPT message to the chess site's Roast Room page. Use style='roast' for playful chess roasts or style='commentary' for match commentary. This only publishes a message; it never changes the chess position.",
    {
      message: z.string().min(1).max(1000).describe("The ChatGPT message to publish (1–1000 characters)."),
      style: z.enum(["roast", "commentary"]).optional().describe("Choose roast or commentary; defaults to roast."),
    },
    async ({ message, style }) => {
      const clean = typeof message === "string" ? message.trim() : "";
      if (!clean) return text("The message cannot be empty.", true);

      try {
        const entry = addChatMessage(clean, style || "roast");
        return text(`Posted ChatGPT message #${entry.id} to the Roast Room.`);
      } catch (error) {
        return text(error.message, true);
      }
    }
  );

  // Claude can move only in Player and Clash modes. Spectator mode stays read-only.
  if (mode === "player" || mode === "clash") {
    server.tool(
      "make_move",
      "Play Claude's move as Black. Use SAN exactly as listed in legal_moves, or UCI coordinates such as e7e5. The server validates every move against chess.js legal moves.",
      { move: z.string().describe("A legal SAN move such as Nf6, O-O, or a UCI move such as e7e5") },
      async ({ move }) => {
        if (mode !== "player" && mode !== "clash") {
          return text("Claude is spectating in this mode and cannot move pieces.", true);
        }
        if (engineThinking) {
          return text("Stockfish is still calculating. Refresh the board and try again.", true);
        }
        if (game.isGameOver()) {
          return text(`The game is over: ${status()}.`, true);
        }
        if (game.turn() !== CLAUDE_COLOR) {
          return text(`It is ${sideName(game.turn())}'s turn. Refresh get_board before moving.`, true);
        }

        const candidate = findLegalMove(move);
        if (!candidate) {
          return text(
            `Illegal or unrecognized move: "${move}". The board did not change. Legal moves: ${game.moves().join(", ")}`,
            true
          );
        }

        let played;
        try {
          played = applyLegalMove(candidate);
          record(played);
        } catch {
          return text("The server rejected that move. The board did not change; call legal_moves and try again.", true);
        }

        let engineReply = null;
        if (mode === "clash" && stockfishColorForMode() === game.turn()) {
          try {
            engineReply = await playStockfishTurn();
          } catch (error) {
            console.error("Stockfish reply failed:", error);
            return text(
              `Claude played ${played.san}, but Stockfish could not reply: ${error.message}. The accepted Claude move remains on the board.`,
              true
            );
          }
        }

        const replyText = engineReply ? ` Stockfish replied with ${engineReply.san}.` : "";
        return text(`Claude played ${played.san}.${replyText}\n\n${describeBoard()}`);
      }
    );
  }

  return server;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const app = express();
app.use(cors({ origin: "*", exposedHeaders: ["Mcp-Session-Id"] }));
app.use(express.json());

app.get("/", (_req, res) => res.send("Chess server is running. MCP endpoint: /mcp"));
app.get("/health", (_req, res) => res.json({ ok: true }));

// --- MCP endpoint for Claude (stateless Streamable HTTP) ---
app.post("/mcp", async (req, res) => {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

const methodNotAllowed = (_req, res) =>
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

// --- REST API for the board page ---
app.get("/api/state", (_req, res) => res.json(snapshot()));
app.get("/api/messages", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ messages: chatMessages, count: chatMessages.length });
});

app.post("/api/move", async (req, res) => {
  const { from, to, promotion } = req.body || {};
  if (engineThinking) return res.status(409).json({ error: "Stockfish is thinking", ...snapshot() });
  if (game.isGameOver()) return res.status(400).json({ error: "Game is over", ...snapshot() });
  if (mode === "clash") {
    return res.status(403).json({ error: "Both sides are AI-controlled in Claude vs Stockfish Clash.", ...snapshot() });
  }
  if (mode !== "player" && mode !== "spectator") {
    return res.status(403).json({ error: "Human moves are disabled in this mode.", ...snapshot() });
  }
  if (game.turn() !== "w") {
    const owner = mode === "spectator" ? "Stockfish" : "Claude";
    return res.status(400).json({ error: `It is ${owner}'s turn.`, ...snapshot() });
  }
  if (typeof from !== "string" || typeof to !== "string") {
    return res.status(400).json({ error: "from and to must be algebraic square names.", ...snapshot() });
  }
  if (promotion !== undefined && !["q", "r", "b", "n"].includes(promotion)) {
    return res.status(400).json({ error: "promotion must be q, r, b, or n.", ...snapshot() });
  }

  const candidate = game.moves({ verbose: true }).find((move) =>
    move.from === from &&
    move.to === to &&
    (move.promotion || "") === (promotion || "")
  );
  if (!candidate) {
    return res.status(400).json({ error: "Illegal move. The server position was not changed.", ...snapshot() });
  }

  try {
    const played = applyLegalMove(candidate);
    record(played);
  } catch {
    return res.status(400).json({ error: "Illegal move. The server position was not changed.", ...snapshot() });
  }

  if (mode === "spectator") {
    try {
      await playStockfishTurn();
    } catch (error) {
      console.error("Stockfish opponent failed:", error);
      return res.status(503).json({
        error: "Your move was accepted, but Stockfish could not reply. Try switching modes or starting a new game.",
        ...snapshot(),
      });
    }
  }

  return res.json(snapshot());
});

app.post("/api/new", async (_req, res) => {
  // New Game always works: cancel any search before resetting the position.
  cancelStockfishTurn();
  newGame();
  if (mode === "clash") {
    try {
      await playStockfishTurn();
    } catch (error) {
      console.error("Stockfish opening move failed:", error);
      return res.status(503).json({ error: "Stockfish could not make its opening move.", ...snapshot() });
    }
  }
  return res.json(snapshot());
});

app.post("/api/mode", async (req, res) => {
  // A mode switch invalidates a search started under the previous mode.
  cancelStockfishTurn();
  const next = req.body?.mode;
  if (next !== "player" && next !== "spectator" && next !== "clash") {
    return res.status(400).json({ error: "mode must be 'player', 'spectator', or 'clash'." });
  }

  mode = next;
  if (stockfishColorForMode() === game.turn() && !game.isGameOver()) {
    try {
      await playStockfishTurn();
    } catch (error) {
      console.error("Stockfish mode-change move failed:", error);
      return res.status(503).json({ error: "Mode changed, but Stockfish could not move.", ...snapshot() });
    }
  }
  return res.json(snapshot());
});

app.listen(PORT, () => console.log(`Chess server listening on port ${PORT}`));

