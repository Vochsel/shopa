// Plug any MCP server in as more tools (social posting, analytics, design tools...).
import { McpClient, StdioTransport, StreamableHttpTransport, createMcpToolName, normalizeMcpInputSchema, toLlmContent } from "@earendil-works/pi-mcp";
import type { McpServerConfig } from "./config.ts";
import type { ShopTool } from "./tool.ts";

export async function connectMcp(servers: Record<string, McpServerConfig>, log: (s: string) => void = () => {}) {
  const clients: McpClient[] = [];
  const tools: ShopTool[] = [];
  const taken = new Set<string>();
  for (const [name, cfg] of Object.entries(servers)) {
    try {
      const client = new McpClient({ name: "shopa", version: "0.1.0" });
      const transport = cfg.url
        ? new StreamableHttpTransport({ url: cfg.url, headers: cfg.headers })
        : new StdioTransport({ command: cfg.command!, args: cfg.args ?? [], env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) } });
      await client.connect(transport);
      clients.push(client);
      for (const t of await client.listTools()) {
        const toolName = createMcpToolName(name, t.name, (n: string) => taken.has(n));
        taken.add(toolName);
        tools.push({
          name: toolName,
          label: t.title ?? t.name,
          description: `[${name}] ${t.description ?? t.name}`,
          parameters: normalizeMcpInputSchema(t.inputSchema) as any,
          risk: cfg.risk ?? "publish",
          execute: async (_id: string, params: any, signal?: AbortSignal) => {
            const r = await client.callTool(t.name, params ?? {}, { signal });
            return { content: toLlmContent(r) as any, details: {}, isError: r.isError === true };
          },
        });
      }
      log(`mcp: ${name} connected`);
    } catch (e: any) {
      log(`mcp: ${name} failed: ${e.message}`);
    }
  }
  return { tools, close: () => Promise.all(clients.map((c) => c.close().catch(() => {}))) };
}
