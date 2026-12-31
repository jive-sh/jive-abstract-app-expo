import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { previewBranchTag } from "jive-abstract-library";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { decodeJsonText } from "../../common/json";
import { appExpoModules } from "../index";
import type { IPreviewClients, PreviewClient } from "./interface";

/** Always npm's own, whatever registry the app's settings name: a pull request can change those. */
const REGISTRY = "https://registry.npmjs.org";

const Manifest = Schema.Struct({ name: Schema.String, version: Schema.String });
/** What npm answers for one version of a package, found by a tag. */
const PublishedVersion = Schema.Struct({ ...Manifest.fields, dist: Schema.Struct({ tarball: Schema.String, integrity: Schema.String }) });
type PublishedVersion = typeof PublishedVersion.Type;

/** The version a preview is published as, which ends in its commit. A tag moved to any other version is refused. */
const PREVIEW_VERSION = /^[0-9A-Za-z.-]+-preview-[0-9a-f]{8}$/;

/** What `npm pack` puts every file of a package under. */
const PACKED_FOLDER = "package/";

/** Where a file of an npm package goes in the package's folder; none for one that would land outside it. */
export function packedPath(path: string): Option.Option<string> {
  if (!path.startsWith(PACKED_FOLDER) || path.includes("\\")) return Option.none();
  const inside = path.slice(PACKED_FOLDER.length);
  return inside.split("/").some((part) => part === "" || part === "." || part === "..") ? Option.none() : Option.some(inside);
}

interface PackageFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** The files of a package npm packed, read in memory: a link in the archive is no file, so it is left out. */
const unpack = (archive: ArrayBuffer): Effect.Effect<ReadonlyArray<PackageFile>, string> =>
  Effect.gen(function* () {
    const packed = yield* Effect.tryPromise({
      try: async () => {
        const files = await new Bun.Archive(archive).files();
        return await Promise.all([...files].map(async ([path, file]) => ({ path, bytes: await file.bytes() })));
      },
      catch: (cause) => `it can't be unpacked: ${String(cause)}`,
    });
    return yield* Effect.forEach(packed, ({ path, bytes }) =>
      Option.match(packedPath(path), {
        onNone: () => Effect.fail(`it holds ${JSON.stringify(path)}, which is outside the package`),
        onSome: (inside) => Effect.succeed({ path: inside, bytes }),
      }),
    );
  });

export class PreviewClientsImpl
  extends implementing(appExpoModules.PreviewClients).uses(FileSystem.FileSystem, HttpClient.HttpClient)
  implements IPreviewClients
{
  *useForBranch(input: { readonly appDir: string; readonly packageName: string; readonly branch: string }): EffectGen<PreviewClient, string> {
    const { packageName, branch } = input;
    const folder = join(input.appDir, "node_modules", packageName);
    const installed = yield* this.installedManifest({ folder, packageName });
    const tag = previewBranchTag(branch);

    const maybePublished = yield* this.publishedUnder({ packageName, tag });
    if (Option.isNone(maybePublished)) {
      yield* Effect.log(
        `Preview talks to the server of ${packageName}@${installed.version}, the app's own dependency: npm has no ${packageName} tagged "${tag}" for branch "${branch}"`,
      );
      return { name: packageName, version: installed.version, maybeBranchTag: Option.none() };
    }
    const { version } = maybePublished.value;
    const files = yield* this.download(maybePublished.value);
    yield* this.replaceFolder({ folder, files });
    yield* Effect.log(`Preview talks to the server of ${packageName}@${version}, which npm has tagged "${tag}" for branch "${branch}"`);
    yield* Effect.logWarning(
      `node_modules now holds that client instead of ${installed.version}, so this job's audit checks the app against it too. A build of ${branch} once merged uses the version in package.json`,
    );
    return { name: packageName, version, maybeBranchTag: Option.some(tag) };
  }

  private *installedManifest(input: { readonly folder: string; readonly packageName: string }): EffectGen<typeof Manifest.Type, string> {
    const path = join(input.folder, "package.json");
    const text = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFileString(path),
      Effect.mapError((e) => `Cannot read ${path}; the app must have its dependencies installed: ${e.message}`),
    );
    const manifest = yield* decodeJsonText({
      schema: Manifest,
      text,
      notJson: (reason) => `${path} is not JSON: ${reason}`,
      wrongShape: (problem) => `${path} is not a package's: ${problem}`,
    });
    if (manifest.name !== input.packageName) {
      return yield* Effect.fail(`${input.packageName} is installed from another package, ${manifest.name}, so its previews can't take its place`);
    }
    return manifest;
  }

  /** The version npm lists under `tag`, checked to be a preview of that very package; none when it has no such tag. */
  private *publishedUnder(input: { readonly packageName: string; readonly tag: string }): EffectGen<Option.Option<PublishedVersion>, string> {
    const { packageName, tag } = input;
    const url = `${REGISTRY}/${packageName.replace("/", "%2f")}/${tag}`;
    const response = yield* this.get(url);
    if (response.status === 404) return Option.none();
    const text = yield* pipe(
      response.text,
      Effect.mapError((e) => `Cannot read ${url}: ${e.message}`),
    );
    if (response.status !== 200) return yield* Effect.fail(`Cannot tell whether npm has a preview for this branch: ${url} answered ${response.status}`);
    const published = yield* decodeJsonText({
      schema: PublishedVersion,
      text,
      notJson: (reason) => `${url} did not answer JSON: ${reason}`,
      wrongShape: (problem) => `${url} did not answer a published version: ${problem}`,
    });
    const isPreviewOfPackage =
      published.name === packageName && PREVIEW_VERSION.test(published.version) && published.dist.tarball.startsWith(`${REGISTRY}/${packageName}/-/`);
    if (!isPreviewOfPackage) {
      return yield* Effect.fail(
        `npm's tag "${tag}" is not on a preview of ${packageName}, but on ${published.name}@${published.version} at ${published.dist.tarball}`,
      );
    }
    return Option.some(published);
  }

  /** The files of the published version, once their archive is the one npm recorded and says it is that version. */
  private *download({ name: packageName, version, dist }: PublishedVersion): EffectGen<ReadonlyArray<PackageFile>, string> {
    const failed = (reason: string) => `Cannot use ${packageName}@${version} from ${dist.tarball}: ${reason}`;
    const response = yield* this.get(dist.tarball);
    if (response.status !== 200) return yield* Effect.fail(failed(`npm answered ${response.status}`));
    const archive = yield* pipe(
      response.arrayBuffer,
      Effect.mapError((e) => failed(e.message)),
    );
    const integrity = `sha512-${createHash("sha512").update(new Uint8Array(archive)).digest("base64")}`;
    if (integrity !== dist.integrity) return yield* Effect.fail(failed(`its integrity is ${integrity}, not the ${dist.integrity} npm recorded`));
    const files = yield* Effect.mapError(unpack(archive), failed);
    const maybeManifest = Option.fromUndefinedOr(files.find(({ path }) => path === "package.json"));
    if (Option.isNone(maybeManifest)) return yield* Effect.fail(failed("it has no package.json"));
    const manifest = yield* decodeJsonText({
      schema: Manifest,
      text: new TextDecoder().decode(maybeManifest.value.bytes),
      notJson: (reason) => failed(`its package.json is not JSON: ${reason}`),
      wrongShape: (problem) => failed(`its package.json names no package: ${problem}`),
    });
    if (manifest.name !== packageName || manifest.version !== version) return yield* Effect.fail(failed(`it holds ${manifest.name}@${manifest.version}`));
    return files;
  }

  /**
   * Writes the files beside the installed package, then puts that folder in its place. The installed files are never
   * written to: Bun may share them with its cache, or link the folder from elsewhere.
   */
  private *replaceFolder(input: { readonly folder: string; readonly files: ReadonlyArray<PackageFile> }): EffectGen<void, string> {
    const { folder, files } = input;
    const fs = this.getDependency(FileSystem.FileSystem);
    const beside = join(dirname(folder), `.${basename(folder)}-preview`);
    yield* pipe(
      Effect.gen(function* () {
        yield* fs.remove(beside, { recursive: true, force: true });
        for (const { path, bytes } of files) {
          yield* fs.makeDirectory(dirname(join(beside, path)), { recursive: true });
          yield* fs.writeFile(join(beside, path), bytes);
        }
        yield* fs.remove(folder, { recursive: true, force: true });
        yield* fs.rename(beside, folder);
      }),
      Effect.mapError((e) => `Cannot put the preview client in ${folder}: ${e.message}`),
    );
  }

  private *get(url: string): EffectGen<HttpClientResponse.HttpClientResponse, string> {
    return yield* pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(url)),
      Effect.mapError((e) => `Cannot read ${url}: ${e.message}`),
    );
  }
}
