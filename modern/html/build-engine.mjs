// Explicit browser-engine build; HTML assembly only reads these artifacts.
import { cargoEnv } from "../../../scripts/cargo.mjs";
import { spawn } from "node:child_process";
import { constants, setPriority } from "node:os";
import { copyFileSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";

const flags = process.argv.slice(2);
// The `iterate` profile by default, for the dev loop (optimized, incremental); --release for a page that ships (the
// workspace's `page` profile: release without cross-crate optimization, which a page's first import pays for). --word: the
// engine of a page that reads no PDFs (Authority Linker). --lite: the PDF engine without the local stores (no SQLite).
// A variant is the engine crate's own features alone (native/legal-structure-node/Cargo.toml), so every crate below
// builds one way for all of them. Each restricted build lives beside the full engine under its own name.
const lite = flags.includes("--lite"), release = flags.includes("--release"), word = flags.includes("--word"),
  alr = flags.includes("--alr"), doc = flags.includes("--doc");
if (flags.some(flag => !["--lite", "--release", "--word", "--alr", "--doc"].includes(flag)) || lite + word + alr > 1 || doc && word)
  throw new Error("Use build-engine.mjs [--lite | --word | --alr] [--doc] [--release]; Cargo overrides are not accepted");
const profile = release ? "page" : "iterate";
// The Beaver checkout being built: the one a build names (BEAVER_CHECKOUT; a worktree reaches this folder by a link),
// else the one holding this folder.
const repo = path.resolve(process.env.BEAVER_CHECKOUT || path.join(import.meta.dirname, "../../.."));
const manifest = path.join(repo, "native/legal-structure-node/Cargo.toml");
const target = "wasm32-wasip1";
// Built in the environment every build of the workspace shares (scripts/cargo.mjs), into its one target folder.
const env = cargoEnv(repo, target), targetDir = env.CARGO_TARGET_DIR;
// The full engine's SQLite for the local A2AJ store is C, which compiles with wasi-sdk's clang.
const sdk = process.env.WASI_SDK_PATH;
if (!sdk) throw new Error("Set WASI_SDK_PATH to a wasi-sdk (github.com/WebAssembly/wasi-sdk/releases): the engine's C compiles with it");
Object.assign(env, { CC_wasm32_wasip1: path.join(sdk, "bin/clang"), AR_wasm32_wasip1: path.join(sdk, "bin/llvm-ar"),
  CFLAGS_wasm32_wasip1: `--sysroot=${path.join(sdk, "share/wasi-sysroot")}` });
const run = (command, args, options) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: "inherit", ...options });
  // The build yields to interactive work.
  child.once("spawn", () => setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL));
  child.once("error", reject);
  child.once("exit", code => code === 0 ? resolve() : reject(new Error(`${command} failed (${code})`)));
});
await run("cargo", ["rustc", "--locked", "--offline", "--profile", profile, "--lib", "--crate-type", "cdylib",
  // A page's engine: Authorities reads PDFs, Word documents, and local SQLite stores; ALR adds --alr; Word-only reads no PDFs.
  "--no-default-features", "--features", `${word ? "docx" : lite ? "legalpdf" : alr ? "legalpdf,stores,alr" : "legalpdf,stores"}${doc ? ",doc" : ""}`,
  "--target", target, "--manifest-path", manifest], { cwd: repo, env });
const built = path.join(targetDir, target, profile, "legal_structure_node.wasm");
// A shipped engine is read from the release folder, under its variant's name; binaryen's optimizer no longer runs over
// it (its inlining cost a first import as cross-crate inlining does). A restricted engine is moved, so the full
// engine's name never holds one.
const placed = path.join(targetDir, target, release ? "release" : profile,
  `legal_structure_node${word ? "-word" : lite ? "-lite" : alr ? "-alr" : ""}.wasm`);
if (placed !== built) {
  mkdirSync(path.dirname(placed), { recursive: true });
  (word || lite || alr ? renameSync : copyFileSync)(built, placed);
}
