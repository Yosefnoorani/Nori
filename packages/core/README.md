# @verlo/core

Zero-dependency compiler core for **Verlo**, an AI-native programming language: parser, CFG/SSA verifier, capability, secret-taint and tenant checks, structured diagnostics with `fix_hint`, `.vrb` binary codec, real Wasm emitter, deterministic simulator, and human view.

Works in Node (>=22) and the browser.

```bash
npm install @verlo/core
```

```js
import { checkSource, compileSource, runModule } from "@verlo/core";

const source = `mod hello
@mode(mem=own, fx=pure, conc=async)
fn answer() -> f64
{
  %0 = add.f64 40.0 2.0
  ret %0
}
`;

console.log(checkSource(source).status);
const compiled = compileSource(source);
console.log(compiled.vrb?.length, "VRB bytes");
```

- Playground: https://yosefnoorani.github.io/Verlo/
- Spec: https://github.com/Yosefnoorani/Verlo/blob/main/spec/VERLO-SPEC.md
- Repository: https://github.com/Yosefnoorani/Verlo

MIT License.
