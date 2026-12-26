# @verlo/mcp

Stdio [Model Context Protocol](https://modelcontextprotocol.io) server for **Verlo**, an AI-native programming language. Installs the `verlo-mcp` binary.

```bash
npx -y @verlo/mcp
```

Example MCP client config:

```json
{
  "mcpServers": {
    "verlo": { "command": "npx", "args": ["-y", "@verlo/mcp"] }
  }
}
```

Tools (11): `verlo_spec`, `verlo_check`, `verlo_fix`, `verlo_fmt`, `verlo_inspect`, `verlo_compile`, `verlo_run`, `verlo_sim`, `verlo_build_and_run`, `verlo_simulate`, `verlo_human_view`.

- Playground: https://yosefnoorani.github.io/Verlo/
- Repository: https://github.com/Yosefnoorani/Verlo

MIT License.
