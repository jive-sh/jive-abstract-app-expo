import { Array as Arr, Option, Result, Schema } from "effect";
import { TestSelection } from "jive-abstract-library";
import { posix } from "node:path";
import { isMaestroConfigFile } from "./conventions";

/** A file reference parsed from a Maestro YAML flow (`runFlow` or `runScript`). */
export interface MaestroReference {
  readonly kind: "runFlow" | "runScript";
  readonly target: string;
}

type YamlNode = string | number | boolean | ReadonlyArray<Option.Option<YamlNode>> | { readonly [key: string]: Option.Option<YamlNode> };

const YamlNodeSchema: Schema.Codec<YamlNode, unknown, never, never> = Schema.suspend(() =>
  Schema.Union([
    Schema.String,
    Schema.Number,
    Schema.Boolean,
    Schema.Array(Schema.OptionFromNullOr(YamlNodeSchema)),
    Schema.Record(Schema.String, Schema.OptionFromNullOr(YamlNodeSchema)),
  ]),
);

const decodeYamlRoot = Schema.decodeUnknownSync(Schema.OptionFromNullOr(YamlNodeSchema));

function isYamlArray(node: YamlNode): node is ReadonlyArray<Option.Option<YamlNode>> {
  return Array.isArray(node);
}

function isYamlRecord(node: YamlNode): node is { readonly [key: string]: Option.Option<YamlNode> } {
  return typeof node === "object" && !Array.isArray(node);
}

/** Recursively collects every `runFlow` and `runScript` file reference in a decoded Maestro YAML document tree. */
function collectReferences(node: YamlNode, out: Array<MaestroReference>): void {
  if (isYamlArray(node)) {
    for (const maybeItem of node) {
      if (Option.isSome(maybeItem)) collectReferences(maybeItem.value, out);
    }
    return;
  }
  if (!isYamlRecord(node)) return;

  for (const [key, maybeValue] of Object.entries(node)) {
    if (Option.isNone(maybeValue)) continue;
    const value = maybeValue.value;
    if (key === "runFlow" || key === "runScript") {
      if (typeof value === "string") {
        out.push({ kind: key, target: value });
      } else if (isYamlRecord(value)) {
        const maybeFile = Option.flatten(Option.fromUndefinedOr(value["file"]));
        if (Option.isSome(maybeFile) && typeof maybeFile.value === "string") {
          out.push({ kind: key, target: maybeFile.value });
        }
        collectReferences(value, out);
      } else {
        collectReferences(value, out);
      }
    } else {
      collectReferences(value, out);
    }
  }
}

/**
 * Parses a Maestro YAML flow file with Bun's YAML parser and extracts all `runFlow` and `runScript` targets
 * (both shorthand strings and `{ file: ... }` mappings, including inside nested `commands:` blocks).
 */
export function parseMaestroReferences(text: string): Result.Result<ReadonlyArray<MaestroReference>, string> {
  try {
    const parsed: unknown = Bun.YAML.parse(text);
    const maybeRoot = decodeYamlRoot(parsed);
    const references: Array<MaestroReference> = [];
    if (Option.isSome(maybeRoot)) collectReferences(maybeRoot.value, references);
    return Result.succeed(references);
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
}

/** Resolves a relative reference from a Maestro YAML file to a normalized `/`-separated package-root path. */
function resolveReferencePath(input: { readonly fromFile: string; readonly target: string }): Option.Option<string> {
  if (input.target.startsWith("/") || input.target.includes("${")) return Option.none();
  const resolved = posix.normalize(posix.join(posix.dirname(input.fromFile), input.target));
  if (resolved === ".." || resolved.startsWith("../") || resolved === ".") return Option.none();
  return Option.some(resolved);
}

/** Reverse BFS from `changedFiles` through the Maestro `runFlow`/`runScript` dependency map. */
function dependentsOf(input: {
  readonly dependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly changedFiles: ReadonlyArray<string>;
}): ReadonlySet<string> {
  const reached = new Set<string>(input.changedFiles);
  for (const path of reached) {
    const maybeDependents = Option.fromUndefinedOr(input.dependents.get(path));
    if (Option.isSome(maybeDependents)) {
      for (const dependent of maybeDependents.value) reached.add(dependent);
    }
  }
  return reached;
}

/**
 * Selects which top-level Maestro flows in `flows` depend on any of `changedFiles`, directly or transitively
 * through `runFlow:` / `runScript:` references. Falls back to `TestSelection.Everything` when `e2e/native/config.yaml`
 * changed or when a flow (or any subflow it reaches) has invalid YAML, a dynamic `${...}` path, or a missing target.
 */
export function selectMaestroFlowsAffectedBy(input: {
  readonly flows: ReadonlyArray<string>;
  readonly trackedFiles: ReadonlyArray<string>;
  readonly yamlContents: ReadonlyMap<string, string>;
  readonly changedFiles: ReadonlyArray<string>;
}): TestSelection {
  const { flows, trackedFiles, yamlContents, changedFiles } = input;
  if (flows.length === 0) return TestSelection.Affected({ testFiles: [], total: 0 });

  const maybeConfigChange = Arr.findFirst(changedFiles, isMaestroConfigFile);
  if (Option.isSome(maybeConfigChange)) return TestSelection.Everything({ reason: `${maybeConfigChange.value} changed` });

  if (changedFiles.length === 0) return TestSelection.Affected({ testFiles: [], total: flows.length });

  const trackedSet = new Set(trackedFiles);
  const dependents = new Map<string, Set<string>>();
  const addDependency = (edge: { readonly file: string; readonly dependency: string }) => {
    if (edge.file === edge.dependency) return;
    Option.match(Option.fromUndefinedOr(dependents.get(edge.dependency)), {
      onNone: () => {
        dependents.set(edge.dependency, new Set([edge.file]));
      },
      onSome: (set) => {
        set.add(edge.file);
      },
    });
  };
  const unfollowable: Array<{ readonly file: string; readonly detail: string }> = [];

  for (const [yamlFile, text] of yamlContents) {
    const parsed = parseMaestroReferences(text);
    if (Result.isFailure(parsed)) {
      unfollowable.push({ file: yamlFile, detail: `unparseable YAML (${parsed.failure})` });
      continue;
    }
    for (const ref of parsed.success) {
      if (ref.target.includes("${")) {
        unfollowable.push({ file: yamlFile, detail: `dynamic ${ref.kind} "${ref.target}"` });
        continue;
      }
      const maybeResolved = resolveReferencePath({ fromFile: yamlFile, target: ref.target });
      if (Option.isNone(maybeResolved) || !trackedSet.has(maybeResolved.value)) {
        unfollowable.push({ file: yamlFile, detail: `${ref.kind} of "${ref.target}"` });
        continue;
      }
      addDependency({ file: yamlFile, dependency: maybeResolved.value });
    }
  }

  for (const { file, detail } of unfollowable) {
    const reached = dependentsOf({ dependents, changedFiles: [file] });
    const maybeFlow = Arr.findFirst(flows, (flow) => reached.has(flow));
    if (Option.isSome(maybeFlow)) {
      const flow = maybeFlow.value;
      const reason = `the Maestro flow graph can't follow ${file}'s ${detail}`;
      return TestSelection.Everything({ reason: flow === file ? reason : `${reason}, which ${flow} depends on` });
    }
  }

  const affected = dependentsOf({ dependents, changedFiles });
  return TestSelection.Affected({
    testFiles: flows.filter((flow) => affected.has(flow)),
    total: flows.length,
  });
}
