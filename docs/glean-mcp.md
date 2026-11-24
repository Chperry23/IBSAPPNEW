# Glean MCP (Cursor)

Cabinet PM agents can use your org Glean instance via MCP.

**Server URL:** `https://545bc5a4-be.glean.com/mcp/default`

## Config

- **This repo:** `.cursor/mcp.json`
- **Your machine (global):** `%USERPROFILE%\.cursor\mcp.json` (updated by Glean’s configure CLI)

Re-run if needed:

```bash
npx -y @gleanwork/configure-mcp-server remote --url https://545bc5a4-be.glean.com/mcp/default --client cursor
```

## After setup

1. **Restart Cursor** so MCP servers reload.
2. On first tool use, complete **Glean OAuth** (Cursor will prompt).
3. In chat/agent, you can search company docs, chat, people, etc. via the `user-glean` tools.

Admin / troubleshooting: [Glean MCP end-user configuration](https://docs.glean.com/user-guide/mcp/end-user-configuration)
