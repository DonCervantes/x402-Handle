import { createHandleMcpServer, type HandleMcpServer } from "./server";

export async function runStdioServer(server?: HandleMcpServer): Promise<void> {
  const handleServer = server ?? createHandleMcpServer();
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        const response = await handleLine(handleServer, line);
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }
}

async function handleLine(server: HandleMcpServer, line: string): Promise<unknown | null> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }
  if (!isRequest(request)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  return server.handleJsonRpc(request);
}

function isRequest(value: unknown): value is Parameters<HandleMcpServer["handleJsonRpc"]>[0] {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "jsonrpc" in value &&
    value.jsonrpc === "2.0" &&
    "method" in value &&
    typeof value.method === "string"
  );
}
