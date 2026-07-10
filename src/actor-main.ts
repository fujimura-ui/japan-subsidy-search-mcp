/**
 * hojokin-mcp Apify Actor版（Standby mode / Streamable HTTP）
 * ツール呼び出しごとに Actor.charge({ eventName: "tool-call" }) で従量課金する。
 */
import { Actor } from "apify";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools, SERVER_INFO } from "./core.js";

await Actor.init();

// Apifyの日次自動テスト対策：Standbyでない通常実行のときは、
// サンプル検索を1件実行して結果をデータセットに出力し、正常終了する
if (process.env.APIFY_META_ORIGIN !== "STANDBY") {
  console.log("Standard run detected — running self-test search against jGrants API.");
  const res = await fetch(
    "https://api.jgrants-portal.go.jp/exp/v1/public/subsidies?keyword=%E8%A8%AD%E5%82%99&sort=acceptance_end_datetime&order=ASC&acceptance=1"
  );
  const json: any = await res.json();
  const items = (json.result ?? []).slice(0, 3).map((r: any) => ({
    id: r.id,
    title: r.title,
    target_area: r.target_area_search ?? null,
    acceptance_end: r.acceptance_end_datetime ?? null,
    note: "Self-test sample. Connect via MCP for full functionality — see README.",
  }));
  await Actor.pushData(
    items.length > 0 ? items : [{ status: "ok", note: "API reachable; no open items for test keyword." }]
  );
  await Actor.exit();
}

const app = express();
app.use(express.json());

// Apifyのreadiness probe（ヘッダー付きGET /）には即200を返す
app.get("/", (_req, res) => {
  res.status(200).send(`${SERVER_INFO.name} v${SERVER_INFO.version} — MCP endpoint: POST /mcp`);
});

// ステートレス運用：リクエストごとにサーバー＋トランスポートを作る
app.post("/mcp", async (req, res) => {
  try {
    const server = new McpServer(SERVER_INFO);
    registerTools(server, async (toolName) => {
      await Actor.charge({ eventName: "tool-call" });
      console.log(`charged: tool-call (${toolName})`);
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("MCP request error:", e);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// ステートレスのためGET/DELETE（セッション系）は非対応と明示する
app.get("/mcp", (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. Use POST (stateless mode)." },
    id: null,
  });
});
app.delete("/mcp", (_req, res) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. Use POST (stateless mode)." },
    id: null,
  });
});

const port = Number(
  process.env.ACTOR_WEB_SERVER_PORT ?? process.env.APIFY_CONTAINER_PORT ?? 3000
);
app.listen(port, () => {
  console.log(`${SERVER_INFO.name} v${SERVER_INFO.version} listening on :${port} (Actor standby)`);
});
