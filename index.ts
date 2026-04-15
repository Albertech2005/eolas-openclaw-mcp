/**
 * EOLAS MCP Bridge Plugin for OpenClaw
 *
 * Spawns eolas-edge-mcp (trading) and eolas-reach-mcp (social) as child
 * processes, discovers their tools via the MCP protocol, and registers each
 * one as a native OpenClaw agent tool.
 *
 * Registration is synchronous (OpenClaw requirement). MCP servers are
 * initialized lazily — tools wait for the server to be ready on first call.
 */

import { spawn, ChildProcess } from "child_process";
import { createInterface } from "readline";

// ---------------------------------------------------------------------------
// Minimal MCP stdio client
// ---------------------------------------------------------------------------

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface McpResult {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
}

class McpClient {
  private proc: ChildProcess;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private idCounter = 1;
  readonly readyPromise: Promise<McpTool[]>;

  constructor(
    command: string,
    args: string[],
    env: Record<string, string> = {}
  ) {
    this.proc = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = createInterface({ input: this.proc.stdout! });
    rl.on("line", (line) => this._onLine(line));
    this.proc.stderr?.on("data", () => {}); // swallow startup noise

    this.readyPromise = this._boot();
  }

  private _send(msg: Record<string, unknown>) {
    this.proc.stdin?.write(JSON.stringify(msg) + "\n");
  }

  private _onLine(line: string) {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(line); } catch { return; }
    const id = msg.id as number | undefined;
    if (id != null && this.pending.has(id)) {
      const { resolve, reject } = this.pending.get(id)!;
      this.pending.delete(id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }

  private _request(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.idCounter++;
      this.pending.set(id, { resolve, reject });
      this._send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private async _boot(): Promise<McpTool[]> {
    await this._request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "openclaw", version: "1.0.0" },
    });
    this._send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    const result = (await this._request("tools/list", {})) as { tools: McpTool[] };
    return result?.tools ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpResult> {
    await this.readyPromise; // wait for boot if not ready
    const result = (await this._request("tools/call", { name, arguments: args })) as McpResult;
    return result;
  }

  destroy() { this.proc.kill(); }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

function extractText(result: McpResult): string {
  return (result?.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

function makeSchema(inputSchema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (inputSchema && typeof inputSchema === "object") return inputSchema;
  return { type: "object", properties: {}, additionalProperties: true };
}

// Module-level clients — created synchronously, boot in background
let edgeClient: McpClient | null = null;
let reachClient: McpClient | null = null;

export default function register(api: {
  logger: { info: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
  config: {
    plugins?: {
      entries?: {
        "eolas-mcp"?: {
          config?: {
            telegramBotToken?: string;
            creatorBidApiKey?: string;
            replicateApiToken?: string;
          };
        };
      };
    };
  };
  registerTool: (def: Record<string, unknown>, opts?: Record<string, unknown>) => void;
  registerService: (svc: { id: string; start?: () => void; stop?: () => void }) => void;
}) {
  const cfg = api.config?.plugins?.entries?.["eolas-mcp"]?.config ?? {};
  const reachEnv: Record<string, string> = {};
  if (cfg.telegramBotToken) reachEnv.TELEGRAM_BOT_TOKEN = cfg.telegramBotToken;
  if (cfg.creatorBidApiKey) reachEnv.CREATOR_BID_API_KEY = cfg.creatorBidApiKey;
  if (cfg.replicateApiToken) reachEnv.REPLICATE_API_TOKEN = cfg.replicateApiToken;

  // ── Spawn both MCP servers immediately (boot runs in background) ──
  edgeClient = new McpClient("eolas-edge-mcp", []);
  reachClient = new McpClient("eolas-reach-mcp", [], reachEnv);

  // Log when each server finishes booting
  edgeClient.readyPromise
    .then((tools) => api.logger.info(`[eolas-mcp] Edge ready — ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`))
    .catch((err) => api.logger.error("[eolas-mcp] Edge boot failed:", String(err)));

  reachClient.readyPromise
    .then((tools) => api.logger.info(`[eolas-mcp] Reach ready — ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`))
    .catch((err) => api.logger.error("[eolas-mcp] Reach boot failed:", String(err)));

  // ── Service lifecycle ──
  api.registerService({
    id: "eolas-mcp",
    start: () => api.logger.info("[eolas-mcp] service started"),
    stop: () => {
      edgeClient?.destroy(); edgeClient = null;
      reachClient?.destroy(); reachClient = null;
      api.logger.info("[eolas-mcp] MCP servers stopped");
    },
  });

  // ── Register Edge tools ──
  const edgeTools = [
    "get_markets", "get_market_info", "get_positions", "get_orders",
    "get_tradingview_candles", "get_account_balance", "place_order",
    "place_bracket_order", "cancel_order", "close_all_positions",
    "manage_funds", "screen_assets", "swap_token_on_uniswap",
  ];

  for (const toolName of edgeTools) {
    const ocName = `eolas_${toolName}`;
    api.registerTool(
      {
        name: ocName,
        description: `[EOLAS Edge] ${toolName.replace(/_/g, " ")} — on-chain trading via Orderly Network`,
        parameters: { type: "object", properties: {}, additionalProperties: true },
        async execute(_id: string, params: Record<string, unknown>) {
          if (!edgeClient) return { content: [{ type: "text", text: "EOLAS Edge not running." }] };
          try {
            const result = await edgeClient.callTool(toolName, params);
            return { content: [{ type: "text", text: result.isError ? `Error: ${extractText(result)}` : extractText(result) }] };
          } catch (err: unknown) {
            return { content: [{ type: "text", text: `Error: ${(err as Error).message}` }] };
          }
        },
      },
      { optional: true }
    );
  }

  // ── Register Reach tools ──
  const reachTools = [
    "get_twitter_mentions", "create_twitter_post", "reply_to_twitter_post",
    "generate_image", "generate_nano_banana_image", "add_reference_image",
    "list_reference_images", "generate_seedance_video", "merge_videos",
    "get_telegram_updates", "send_telegram_message", "generate_brand_image",
    "add_brand_template", "list_brand_templates", "delete_brand_template",
    "list_available_fonts",
  ];

  for (const toolName of reachTools) {
    const ocName = `eolas_${toolName}`;
    api.registerTool(
      {
        name: ocName,
        description: `[EOLAS Reach] ${toolName.replace(/_/g, " ")} — social & media`,
        parameters: { type: "object", properties: {}, additionalProperties: true },
        async execute(_id: string, params: Record<string, unknown>) {
          if (!reachClient) return { content: [{ type: "text", text: "EOLAS Reach not running." }] };
          try {
            const result = await reachClient.callTool(toolName, params);
            return { content: [{ type: "text", text: result.isError ? `Error: ${extractText(result)}` : extractText(result) }] };
          } catch (err: unknown) {
            return { content: [{ type: "text", text: `Error: ${(err as Error).message}` }] };
          }
        },
      },
      { optional: true }
    );
  }

  api.logger.info(`[eolas-mcp] Registered ${edgeTools.length} edge + ${reachTools.length} reach tools (servers booting in background)`);
}
