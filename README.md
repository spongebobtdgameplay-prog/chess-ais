# Chess with Claude

One repo, two parts:

- `server.js` + `package.json` (repo root): the Node backend on Render. It keeps the real board in chess.js, serves a REST API for the board page, and exposes an MCP endpoint at `/mcp` for Claude.
- `docs/index.html`: the board page for GitHub Pages.

## 1. Backend on Render
- Build command: `npm install`
- Start command: `npm start`
- Root directory: leave empty (server.js is in the repo root)
- Check it works: open https://chess-ais.onrender.com/health, you should see `{"ok":true}`.

## 2. Board page on GitHub Pages
- Repo Settings > Pages > Deploy from a branch > pick your branch and the `/docs` folder.
- If your Render URL changes, edit the `API` line near the bottom of `docs/index.html`.

## 3. Connect Claude
- Claude: Customize > Connectors > Add custom connector.
- URL: https://chess-ais.onrender.com/mcp (no port, no auth).
- Turn the connector on for the chat, then say "your move" after each of your moves.

## Modes
- Player: Claude has get_board, legal_moves, get_history and make_move (Black only).
- Spectator: make_move is removed and refused. Claude can read the board and comment only.
Switch modes with the dropdown on the board page. Reopen the connector or start a new chat if Claude still shows the old tool list.

## Notes
- The game lives in server memory. Render's free tier sleeps when idle and a restart resets the game.
- Anyone with your server URL can move pieces. Fine for a hobby project; add auth if you share it widely.
- Pawn promotion auto-picks a queen.
