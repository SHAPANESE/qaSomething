import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const PORT = Number(process.env.PORT ?? 3200);
const dir = path.dirname(fileURLToPath(import.meta.url));

// The ticket (TASK-7 AC3) caps a title at 80 characters. The server uses 100.
const TITLE_MAX = 80;
const PLANTED_MAX = 100;
const fixtureSettings = await readFile(path.join(dir, ".qa-agent", "fixture-settings.json"), "utf8").catch(
  (error) => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  },
);
const titleLimit = JSON.parse(fixtureSettings).titleLimit ?? PLANTED_MAX;

const server = createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    const html = await readFile(path.join(dir, "public", "index.html"), "utf8");
    res.writeHead(200, { "content-type": "text/html" });
    res.end(html);
    return;
  }

  if (req.method === "POST" && req.url === "/api/tasks") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let title = "";
    let priority = "low";
    try {
      ({ title = "", priority = "low" } = JSON.parse(body || "{}"));
    } catch {
      /* ignore malformed body */
    }

    const trimmed = String(title).trim();
    if (trimmed === "") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Title is required" }));
      return;
    }

    // The default fixture plants the AC3 defect. The agent pilot also replays
    // the same test against a fixture that enforces the correct limit.
    if (trimmed.length > titleLimit) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: `Title must be ${TITLE_MAX} characters or fewer` }));
      return;
    }

    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, task: { title: trimmed, priority } }));
    return;
  }

  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, () => console.log(`task-app on http://localhost:${PORT}`));
