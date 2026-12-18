# @handle/mcp-server

An MCP stdio server that keeps the Stellar signing key inside the server process.
It exposes:

- `handle_discover(category, max_price)` — ranked providers with Trust Score breakdown
- `handle_quote(provider_id, params)` — the provider's 402 challenge without paying
- `handle_pay_and_call(provider_id, params, max_usdc)` — pay and call
- `handle_receipts(since)` — payment history for the server process

## Claude Desktop / Claude Code

Use `bunx` to run the published package:

```json
{
  "mcpServers": {
    "handle": {
      "command": "bunx",
      "args": ["@handle/mcp-server"],
      "env": {
        "HANDLE_AGENT_SECRET": "S...",
        "HANDLE_BFF_URL": "http://localhost:3001",
        "HANDLE_NETWORK": "testnet",
        "HANDLE_DAILY_BUDGET_USDC": "10"
      }
    }
  }
}
```

The signing key is read only by the MCP server process. `HANDLE_AGENT_SECRET`
may also be supplied through an OS keychain-backed command wrapper.

`HANDLE_DAILY_BUDGET_USDC` is a UTC daily spending limit. The
`handle_pay_and_call` `max_usdc` argument is the per-call guard.
