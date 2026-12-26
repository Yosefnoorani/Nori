# @verlo/cli

Command-line toolchain for **Verlo**, an AI-native programming language. Installs the `verlo` binary.

```bash
npm install -g @verlo/cli
verlo check app.verlo
verlo check app.verlo --json
verlo fix app.verlo --write
verlo fmt app.verlo --check
verlo build app.verlo -o app.vrb
verlo run app.verlo --fn main
verlo explain E420_SECRET_LEAK
verlo lsp
```

Commands: `check`, `fix`, `fmt`, `explain`, `lsp`, `build`, `run`, `serve`, `journal`, `sim`, `view`, `bench`, `compat`, `decode`, `hex`.

- Playground: https://yosefnoorani.github.io/Verlo/
- Repository: https://github.com/Yosefnoorani/Verlo

MIT License.
