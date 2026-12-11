import express from "express";
import cors from "cors";
import { Chess } from "chess.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = process.env.PORT || 3000;
const MAX_STRIKES = 3; // illegal moves in a row before the server plays for Claude

// ---------------------------------------------------------------------------
// Game state (one shared game, kept in memory; resets if Render restarts)
// ---------------------------------------------------------------------------
let game = new Chess();
let mode = "player"; // "player" = Claude plays black, "spectator" = Claude is read-only
let strikes = 0;
let lastMove = null;

const CLAUDE_COLOR = "b";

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

function snapshot() {
  return {
    fen: game.fen(),
    turn: game.turn(),
    check: game.inCheck(),
    gameOver: game.isGameOver(),
    result: status(),
    mode,
    strikes,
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

function newGame() {
  game = new Chess();
  strikes = 0;
  lastMove = null;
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
    `Side to move: ${s.turn === "w" ? "White (the human)" : "Black (Claude)"}`,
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

  // In spectator mode this tool is not offered at all, and the handler refuses
  // anyway in case a client cached an older tool list.
  if (mode === "player") {
    server.tool(
      "make_move",
      "Play Black's move. Pass one move in SAN exactly as it appears in legal_moves. Illegal moves are rejected and the board does not change.",
      { move: z.string().describe("Move in SAN, e.g. e5, Nf6, O-O, exd5, e8=Q") },
      async ({ move }) => {
        if (mode !== "player") {
          return text("Spectator mode: you cannot move pieces.", true);
        }
        if (game.isGameOver()) {
          return text(`The game is over: ${status()}.`, true);
        }
        if (game.turn() !== CLAUDE_COLOR) {
          return text("It is White's turn. Wait for the human to move, then call get_board.", true);
        }

        try {
          const m = game.move(move.trim());
          strikes = 0;
          record(m);
          return text(`Played ${m.san}.\n\n${describeBoard()}`);
        } catch {
          strikes += 1;
          if (strikes >= MAX_STRIKES) {
            const options = game.moves();
            const pick = options[Math.floor(Math.random() * options.length)];
            const m = game.move(pick);
            strikes = 0;
            record(m);
            return text(
              `"${move}" was illegal (strike ${MAX_STRIKES} of ${MAX_STRIKES}). The server played ${m.san} for you.\n\n${describeBoard()}`
            );
          }
          return text(
            `Illegal move: "${move}". The board did not change. Strike ${strikes} of ${MAX_STRIKES}. Legal moves: ${game.moves().join(", ")}`,
            true
          );
        }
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

app.post("/api/move", (req, res) => {
  const { from, to, promotion } = req.body || {};
  if (game.isGameOver()) return res.status(400).json({ error: "Game is over", ...snapshot() });
  if (mode === "player" && game.turn() !== "w") {
    return res.status(400).json({ error: "It is Claude's turn", ...snapshot() });
  }
  try {
    const m = game.move({ from, to, promotion: promotion || "q" });
    strikes = 0;
    record(m);
    res.json(snapshot());
  } catch {
    res.status(400).json({ error: "Illegal move", ...snapshot() });
  }
});

app.post("/api/new", (_req, res) => {
  newGame();
  res.json(snapshot());
});

app.post("/api/mode", (req, res) => {
  const next = req.body?.mode;
  if (next !== "player" && next !== "spectator") {
    return res.status(400).json({ error: "mode must be 'player' or 'spectator'" });
  }
  mode = next;
  res.json(snapshot());
});

app.listen(PORT, () => console.log(`Chess server listening on port ${PORT}`));
