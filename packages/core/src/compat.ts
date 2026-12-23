import type { ModuleAst, SchemaNode } from "./ast.js";
import { typeToString } from "./ast.js";
import { diag, type Diagnostic } from "./diagnostics.js";

export function schemasOf(mod: ModuleAst): Map<string, SchemaNode> {
  const m = new Map<string, SchemaNode>();
  for (const d of mod.decls) if (d.kind === "schema") m.set(d.name, d);
  return m;
}

export function checkCompatPair(from: SchemaNode, to: SchemaNode, line: number): Diagnostic[] {
  const out: Diagnostic[] = [];
  const toFields = new Map(to.fields.map((f) => [f.name, f]));
  for (const f of from.fields) {
    const next = toFields.get(f.name);
    if (!next) {
      out.push(diag({
        fn: null, instr: null, code: "E610_BREAKING_SCHEMA",
        message: `schema ${from.name} -> ${to.name}: field '${f.name}' was removed`,
        fix_hint: `Keep field '${f.name}' on ${to.name} or introduce a new versioned reader.`,
        line,
      }));
      continue;
    }
    if (typeToString(f.type) !== typeToString(next.type)) {
      out.push(diag({
        fn: null, instr: null, code: "E610_BREAKING_SCHEMA",
        message: `schema ${from.name} -> ${to.name}: field '${f.name}' changed type ${typeToString(f.type)} -> ${typeToString(next.type)}`,
        fix_hint: `Keep '${f.name}' as ${typeToString(f.type)} or add a new field instead of changing the type.`,
        line,
      }));
    }
  }
  for (const f of to.fields) {
    if (!from.fields.some((x) => x.name === f.name)) {
      out.push(diag({
        fn: null, instr: null, code: "E610_BREAKING_SCHEMA",
        message: `schema ${from.name} -> ${to.name}: required field '${f.name}' was added`,
        fix_hint: `Make '${f.name}' optional in a compatibility window, or bump a major version.`,
        line,
      }));
    }
  }
  return out;
}

export function checkCompat(mod: ModuleAst): Diagnostic[] {
  const schemas = schemasOf(mod);
  const out: Diagnostic[] = [];
  for (const d of mod.decls) {
    if (d.kind !== "compat") continue;
    const from = schemas.get(d.from);
    const to = schemas.get(d.to);
    if (!from || !to) {
      out.push(diag({
        fn: null, instr: null, code: "E610_BREAKING_SCHEMA",
        message: `@compat(${d.from} -> ${d.to}) references a missing schema`,
        fix_hint: `Declare both schema ${d.from} and schema ${d.to}.`,
        line: d.line,
      }));
      continue;
    }
    out.push(...checkCompatPair(from, to, d.line));
  }
  return out;
}

export function checkCompatModules(oldMod: ModuleAst, newMod: ModuleAst): Diagnostic[] {
  const a = schemasOf(oldMod);
  const b = schemasOf(newMod);
  const out: Diagnostic[] = [];
  for (const [name, schema] of a) {
    const next = b.get(name);
    if (!next) {
      out.push(diag({
        fn: null, instr: null, code: "E610_BREAKING_SCHEMA",
        message: `schema ${name} was removed`,
        fix_hint: `Keep schema ${name} or publish a new module name.`,
        line: schema.line,
      }));
      continue;
    }
    out.push(...checkCompatPair(schema, next, next.line));
  }
  return out;
}
