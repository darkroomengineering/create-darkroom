#!/usr/bin/env node
/**
 * create-darkroom — scaffold a darkroom.engineering project.
 *
 *   bun create darkroom [name] [options]
 *   npm create darkroom@latest -- [name] [options]
 *
 * Clones a starter (satus or novus) at a git ref, strips the starter's own repo
 * metadata, then delegates integration selection to the starter's in-repo
 * `setup:project` script. This CLI deliberately knows nothing about individual
 * integrations — that logic lives (and is tested) in each starter, so the CLI
 * never drifts.
 *
 * Options:
 *   --starter <satus|novus>   Skip the starter prompt
 *   --ref <branch|tag>        Clone a specific ref (default: main)
 *   --preset <key>            Pass-through to setup:project (non-interactive)
 *                             satus: editorial|studio|boutique|gallery|blank
 *   --keep <id,id,...>        Pass-through to setup:project ('' = lean build)
 *                             satus: sanity,shopify,hubspot,mailchimp,webgl,theatre
 *   --clean-homepage          Pass-through to setup:project
 *   --skip-setup              Clone + install only, run setup:project later
 *   --skip-install            Skip dependency installation
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as p from '@clack/prompts'
import pc from 'picocolors'

const STARTERS = {
  satus: {
    repo: 'https://github.com/darkroomengineering/satus.git',
    label: 'Satūs — Next.js',
    hint: 'Next.js 16, React 19, Tailwind v4, integrations: Sanity, Shopify, HubSpot, Mailchimp, WebGL, Theatre.js',
    hasSetup: true,
    note: undefined,
  },
  novus: {
    repo: 'https://github.com/darkroomengineering/novus.git',
    label: 'Novus — React Router',
    hint: 'React Router 7, React 19, Tailwind v4, Vite 8',
    hasSetup: false,
    // novus boots the bundled marketing site by default; a real project has to
    // opt into its own routes. Surfaced here because nothing else tells you.
    note: 'novus serves the bundled `example/` site until you point `appDirectory` at `app/` in react-router.config.ts',
  },
} as const

type StarterId = keyof typeof STARTERS

/**
 * Files that describe the *starter repo* rather than a project built from it.
 * They are harmless in the starter and wrong in a clone: FUNDING points at
 * darkroom's sponsors, the Slack and dependabot-automerge workflows are pinned
 * to darkroom's Vercel team and branch protection, and the changelog belongs to
 * the template's own history. Paths are relative to the project root; missing
 * entries are skipped, so this list can safely name files from either starter.
 *
 * LICENSE is deliberately NOT here. The starters are MIT, which requires the
 * notice to travel with substantial portions of the code — a scaffold is one.
 * Replace it by hand if the project ships under different terms.
 */
const STARTER_ONLY_PATHS = [
  '.github/FUNDING.yml',
  '.github/workflows/lighthouse-to-slack.yml',
  '.github/workflows/automerge-dependabot.yml',
  'CHANGELOG.md',
  'plans',
] as const

const VALUE_FLAGS = ['--starter', '--ref', '--preset', '--keep'] as const
const BOOLEAN_FLAGS = [
  '--clean-homepage',
  '--skip-setup',
  '--skip-install',
] as const

interface Args {
  name?: string
  starter?: StarterId
  ref: string
  preset?: string
  keep?: string
  cleanHomepage: boolean
  skipSetup: boolean
  skipInstall: boolean
}

/** Parse argv, failing loudly on unknown flags and flags missing a value. */
export function parseArgs(argv: string[]): Args {
  const positional: string[] = []
  const values = new Map<string, string>()
  const booleans = new Set<string>()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string

    if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      const value = argv[i + 1]
      if (value === undefined || (value.startsWith('--') && value !== '--')) {
        throw new Error(`${arg} requires a value`)
      }
      values.set(arg, value)
      i++
    } else if ((BOOLEAN_FLAGS as readonly string[]).includes(arg)) {
      booleans.add(arg)
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  if (positional.length > 1) {
    throw new Error(`Expected one project name, got: ${positional.join(', ')}`)
  }

  const starter = values.get('--starter')
  if (starter !== undefined && !(starter in STARTERS)) {
    throw new Error(
      `Unknown starter "${starter}" — expected ${Object.keys(STARTERS).join(' or ')}`,
    )
  }

  if (values.has('--preset') && values.has('--keep')) {
    throw new Error('--preset and --keep are mutually exclusive')
  }

  return {
    name: positional[0],
    starter: starter as StarterId | undefined,
    ref: values.get('--ref') ?? 'main',
    preset: values.get('--preset'),
    keep: values.get('--keep'),
    cleanHomepage: booleans.has('--clean-homepage'),
    skipSetup: booleans.has('--skip-setup'),
    skipInstall: booleans.has('--skip-install'),
  }
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/

function validateName(name: string): string | undefined {
  if (!NAME_PATTERN.test(name)) {
    return 'Use lowercase letters, numbers, dots, dashes and underscores (must start alphanumeric)'
  }
  if (existsSync(resolve(process.cwd(), name))) {
    return `Directory "${name}" already exists`
  }
  return undefined
}

function commandExists(command: string): boolean {
  return spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0
}

/** Run a command with inherited stdio; returns true on exit code 0. */
function run(command: string, args: string[], cwd?: string): boolean {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
  return result.status === 0
}

function fail(message: string): never {
  p.cancel(message)
  process.exit(1)
}

async function promptName(): Promise<string> {
  const answer = await p.text({
    message: 'Project name?',
    placeholder: 'my-project',
    validate: (value) => (value ? validateName(value) : 'Name is required'),
  })
  if (p.isCancel(answer)) fail('Cancelled')
  return answer
}

async function promptStarter(): Promise<StarterId> {
  const answer = await p.select({
    message: 'Which starter?',
    options: (Object.keys(STARTERS) as StarterId[]).map((id) => ({
      value: id,
      label: STARTERS[id].label,
      hint: STARTERS[id].hint,
    })),
  })
  if (p.isCancel(answer)) fail('Cancelled')
  return answer
}

/**
 * Rewrite the cloned package.json into a fresh project manifest.
 *
 * `description` stays empty so metadata consumers retain a string field without
 * inheriting starter copy. `license` stays: it matches the LICENSE file the
 * scaffold keeps for MIT attribution.
 */
export function personalizePackageJson(
  projectPath: string,
  name: string,
): void {
  const pkgPath = join(projectPath, 'package.json')
  const pkg: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg)) {
    throw new Error('Starter package.json must contain an object')
  }
  const identity = { name, version: '0.1.0', private: true, description: '' }
  // Reserve canonical field order, then override the starter's identity values.
  const personalized = { ...identity, ...pkg, ...identity }
  writeFileSync(pkgPath, `${JSON.stringify(personalized, null, 2)}\n`)
}

/** Delete the starter's own repo metadata from the new project. */
function removeStarterOnlyPaths(projectPath: string): void {
  for (const relative of STARTER_ONLY_PATHS) {
    rmSync(join(projectPath, relative), { recursive: true, force: true })
  }
}

/** Bytes read per chunk while hashing a file. */
const HASH_CHUNK = 1024 * 1024
const GIT_TIMEOUT_MS = 30_000

/**
 * Open for reading without following a final symlink and without blocking on a
 * FIFO that was swapped in after the `lstat`, require a regular file, then
 * check again that the parent still resolves inside the clone and that the
 * path still names the file that was opened.
 *
 * SHORTCUT: Node and Bun have no `openat`, so the descriptor cannot be walked
 * from the clone root one component at a time. The recheck narrows the window
 * between the parent check and the read, it does not close it: a process that
 * swaps a parent directory to a symlink and back between the two checks still
 * gets one read through. Ceiling: the file is hashed, never printed or kept,
 * and the only output is "changed or unchanged". Upgrade when Bun or Node
 * exposes `openat` or `O_RESOLVE_BENEATH`, then open each component from a
 * descriptor on the clone root and drop `parentIsInsideClone`.
 */
function hashFile(path: string): string {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(HASH_CHUNK)
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  const fd = openSync(path, flags)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile()) throw new Error(`Not a regular file: ${path}`)
    const parent = dirname(path)
    if (realpathSync(parent) !== parent) {
      throw new Error(`Parent moved while opening: ${path}`)
    }
    const named = lstatSync(path)
    if (named.dev !== opened.dev || named.ino !== opened.ino) {
      throw new Error(`File replaced while opening: ${path}`)
    }
    for (;;) {
      const read = readSync(fd, buffer, 0, HASH_CHUNK, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * Decode `git ls-files -z` output into paths. The decoder is strict: lossy
 * decoding would map different invalid byte sequences to the same replacement
 * characters and merge distinct paths, so one invalid path throws. It keeps a
 * leading U+FEFF (`ignoreBOM`): by default the decoder drops it, which would
 * turn a real directory named "\uFEFF.." into "..".
 */
export function decodePathList(output: Uint8Array): string[] {
  const text = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(output)
  return text.split('\0').filter((entry) => entry !== '')
}

/**
 * A listed path must stay a plain relative path under the clone: not empty, not
 * absolute, and no empty, "." or ".." component. `join` would otherwise
 * normalize such a path to somewhere outside the clone.
 */
export function isSafeRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || isAbsolute(path)) return false
  return path
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..')
}

/**
 * Whether the directory that holds `relativePath` can be read without crossing
 * a symlink: its real path must equal its lexical path under the clone's real
 * path. `lstat` only guards the final component, so a tracked directory that
 * became a symlink would otherwise let a listed child be read from outside the
 * clone. A parent that is gone means the file is missing, not an error. Results
 * are cached per directory. A symlinked ancestor throws, which makes the whole
 * snapshot undefined: the CLI cannot tell what setup did there.
 */
function parentIsInsideClone(
  realRoot: string,
  relativePath: string,
  cache: Map<string, boolean>,
): boolean {
  const directory = dirname(relativePath)
  const cached = cache.get(directory)
  if (cached !== undefined) return cached
  const lexical = join(realRoot, directory)
  let present: boolean
  try {
    if (realpathSync(lexical) !== lexical) {
      throw new Error(`Symlinked ancestor for ${relativePath}`)
    }
    present = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    present = false
  }
  cache.set(directory, present)
  return present
}

/**
 * One path's contribution to the fingerprint: raw bytes plus the permission
 * bits for a file, the link's own target bytes for a symlink (never the file it
 * points to), a fixed marker for a missing path or a directory (a nested
 * repository), and the bare type for a FIFO, socket or device, which is never
 * opened. Only a missing path is tolerated; any other failure throws.
 */
function fingerprintEntry(
  realRoot: string,
  relativePath: string,
  cache: Map<string, boolean>,
): string {
  if (!parentIsInsideClone(realRoot, relativePath, cache)) return 'missing'
  const path = join(realRoot, relativePath)
  let stat: Stats
  try {
    stat = lstatSync(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // ENOTDIR: an ancestor that was a directory is now a file.
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
    throw error
  }
  if (stat.isSymbolicLink()) {
    // Raw bytes: UTF-8 decoding would merge targets that differ in invalid bytes.
    return `link:${readlinkSync(path, { encoding: 'buffer' }).toString('hex')}`
  }
  if (stat.isFile()) {
    return `file:${(stat.mode & 0o7777).toString(8)}:${hashFile(path)}`
  }
  if (stat.isDirectory()) return 'dir'
  if (stat.isFIFO()) return 'fifo'
  if (stat.isSocket()) return 'socket'
  if (stat.isCharacterDevice()) return 'char-device'
  if (stat.isBlockDevice()) return 'block-device'
  return 'other'
}

/**
 * Fingerprint the project's working tree, or undefined when it cannot be read.
 * It covers every tracked file, every untracked file and every ignored file (a
 * dotenv file, for example), so a deletion, an edit, a new file, a permission
 * change or a symlink retarget all change it. Ignored directories
 * (`node_modules`, `.next`) are left out so the walk stays cheap. `git status`
 * would miss a file that setup edits while it already shows as modified, which
 * is every file the scaffold touched earlier.
 *
 * Git only lists the paths (`ls-files`); it never stages, hashes or writes
 * anything, so no clean filter (Git LFS, `filter.<name>.clean`) runs and
 * nothing lands in `.git`. File contents are hashed here from the raw bytes,
 * and only regular files are opened.
 *
 * Never throws: setup must still run, and its own failure must stay visible,
 * so any error here (a non-UTF-8 path, a symlinked ancestor, an unreadable
 * file) yields undefined, which callers report as "unknown".
 */
export function snapshotTree(
  projectPath: string,
  timeoutMs = GIT_TIMEOUT_MS,
): string | undefined {
  return createSnapshotter(projectPath, timeoutMs)()
}

/** Where the project root was when the snapshotter was created. */
interface RootIdentity {
  path: string
  dev: number
  ino: number
}

function captureRoot(projectPath: string): RootIdentity | undefined {
  try {
    const { dev, ino } = statSync(projectPath)
    return { path: realpathSync(projectPath), dev, ino }
  } catch {
    return undefined
  }
}

function rootIsUnchanged(projectPath: string, root: RootIdentity): boolean {
  const now = captureRoot(projectPath)
  return (
    now !== undefined &&
    now.path === root.path &&
    now.dev === root.dev &&
    now.ino === root.ino
  )
}

/**
 * Pin the project root now and return a function that snapshots it. Setup may
 * replace the clone with a symlink to another repository; every snapshot from
 * the returned function checks the root still has the captured canonical path,
 * device and inode, and is undefined otherwise, so two snapshots never compare
 * unrelated trees. A root that cannot be captured makes every snapshot
 * undefined.
 *
 * Both git calls have a timeout: git reads ignore rules before any of the
 * non-blocking opens below apply, so a FIFO left at `.gitignore` would
 * otherwise block it forever. A timeout kills git and yields undefined.
 */
export function createSnapshotter(
  projectPath: string,
  timeoutMs = GIT_TIMEOUT_MS,
): () => string | undefined {
  const root = captureRoot(projectPath)
  return () => {
    if (root === undefined) return undefined
    try {
      if (!rootIsUnchanged(projectPath, root)) return undefined
      return fingerprintTree(projectPath, root, timeoutMs)
    } catch {
      return undefined
    }
  }
}

function fingerprintTree(
  projectPath: string,
  root: RootIdentity,
  timeoutMs: number,
): string | undefined {
  const list = (...args: string[]): string[] => {
    const result = spawnSync('git', ['ls-files', '-z', ...args], {
      cwd: projectPath,
      maxBuffer: 256 * 1024 * 1024,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    })
    // A timeout sets `error` and leaves `status` null.
    if (result.error !== undefined || result.status !== 0) {
      throw new Error('git ls-files failed')
    }
    // `ls-files --others` warns about a directory it cannot open and still
    // exits 0, which would leave the same files out of both snapshots.
    if (result.stderr.length > 0) {
      throw new Error(`git ls-files warned: ${result.stderr.toString()}`)
    }
    return decodePathList(result.stdout)
  }

  // Ignored directories come back as one entry ending in "/"; skip them.
  const ignored = list(
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ).filter((entry) => !entry.endsWith('/'))
  const paths = new Set([
    ...list('--cached'),
    // A nested repository is listed as one entry ending in "/".
    ...list('--others', '--exclude-standard').map((entry) =>
      entry.endsWith('/') ? entry.slice(0, -1) : entry,
    ),
    ...ignored,
  ])

  for (const path of paths) {
    if (!isSafeRelativePath(path)) throw new Error(`Unsafe path: ${path}`)
  }

  // The listing ran in whatever `projectPath` resolved to then; make sure that
  // was still the pinned root before any file is read.
  if (!rootIsUnchanged(projectPath, root)) return undefined

  const cache = new Map<string, boolean>()
  const fingerprint = createHash('sha256')
  for (const path of [...paths].sort()) {
    fingerprint.update(`${path}\0${fingerprintEntry(root.path, path, cache)}\0`)
  }
  return fingerprint.digest('hex')
}

/**
 * Explain a failed `setup:project`. Matching snapshots prove less than "nothing
 * changed": ignored directories are not walked and git's clean filters can make
 * different contents hash the same. So the unchanged message only says what was
 * checked. Setup may also have crashed or failed to start before printing any
 * recovery steps, so every message points at them conditionally.
 */
export function setupFailureMessage(
  before: string | undefined,
  after: string | undefined,
  directory: string,
): string {
  if (before === undefined || after === undefined) {
    return `setup:project failed and create-darkroom could not tell whether it changed files in ${directory}. Check \`git status\` and any recovery steps printed above before re-running it`
  }
  if (before === after) {
    return `setup:project failed. create-darkroom detected no changes in the files it checked. Follow any recovery steps printed above before re-running \`bun run setup:project\` in ${directory}`
  }
  return `setup:project failed after changing files in ${directory}. Follow any recovery steps printed above before re-running it`
}

async function main(): Promise<void> {
  let args: Args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(pc.red((error as Error).message))
    process.exit(1)
  }

  p.intro(pc.inverse(' create-darkroom '))

  if (args.name !== undefined) {
    const nameError = validateName(args.name)
    if (nameError) fail(nameError)
  }

  const name = args.name ?? (await promptName())
  const starterId = args.starter ?? (await promptStarter())
  const starter = STARTERS[starterId]

  // These only mean something to a starter that ships setup:project. Accepting
  // them silently would let a CI invocation think it configured integrations
  // that were never applied.
  if (!starter.hasSetup) {
    const unsupported = [
      args.preset !== undefined && '--preset',
      args.keep !== undefined && '--keep',
      args.cleanHomepage && '--clean-homepage',
    ].filter((flag): flag is string => flag !== false)

    if (unsupported.length > 0) {
      fail(
        `${unsupported.join(', ')} ${unsupported.length === 1 ? 'is' : 'are'} not supported by ${starterId} — it has no integration setup step`,
      )
    }
  }

  const projectPath = resolve(process.cwd(), name)

  if (!commandExists('git')) {
    fail('git is required — install it from https://git-scm.com')
  }
  if (!commandExists('bun')) {
    fail(
      'bun is required by darkroom starters — install it from https://bun.sh',
    )
  }

  // 1. Clone the starter. History is stripped in step 4, once setup has run.
  p.log.step(`Cloning ${starter.label} (${args.ref})…`)
  const cloned = run('git', [
    'clone',
    '--depth',
    '1',
    '--branch',
    args.ref,
    starter.repo,
    projectPath,
  ])
  if (!cloned) {
    fail(`Failed to clone ${starter.repo} at ref "${args.ref}"`)
  }

  personalizePackageJson(projectPath, name)
  removeStarterOnlyPaths(projectPath)

  // 2. Install — required before setup:project, which imports dependencies.
  if (!args.skipInstall) {
    p.log.step('Installing dependencies…')
    if (!run('bun', ['install'], projectPath)) {
      fail('bun install failed')
    }
  }

  // 3. Delegate integration selection to the starter's own setup script.
  const runSetup = starter.hasSetup && !args.skipSetup && !args.skipInstall
  if (runSetup) {
    const setupArgs = ['run', 'setup:project']
    if (args.preset !== undefined) setupArgs.push('--preset', args.preset)
    if (args.keep !== undefined) setupArgs.push('--keep', args.keep)
    if (args.cleanHomepage) setupArgs.push('--clean-homepage')

    const snapshot = createSnapshotter(projectPath)
    const before = snapshot()
    if (!run('bun', setupArgs, projectPath)) {
      fail(setupFailureMessage(before, snapshot(), name))
    }
  } else if (starter.hasSetup) {
    p.log.info('Skipping integration setup — run `bun run setup:project` later')
  }

  // 4. Fresh git history.
  rmSync(join(projectPath, '.git'), { recursive: true, force: true })
  run('git', ['init', '--quiet'], projectPath)
  run('git', ['add', '-A'], projectPath)
  const committed = run(
    'git',
    ['commit', '--quiet', '-m', 'Initial commit from create-darkroom'],
    projectPath,
  )
  if (!committed) {
    p.log.warn(
      'Could not create the initial commit (missing git identity?) — changes are staged',
    )
  }

  if (starter.note !== undefined) {
    p.log.info(starter.note)
  }

  p.outro(
    `Done. Next steps:\n\n  ${pc.cyan(`cd ${name}`)}\n  ${pc.cyan('bun dev')}`,
  )
}

/**
 * True when this file is the process entry point rather than an import.
 * `process.argv[1]` is the `.bin` symlink npm installs, so both sides are
 * resolved through realpath before comparing.
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  main().catch((error) => {
    console.error(
      pc.red(error instanceof Error ? error.message : String(error)),
    )
    process.exit(1)
  })
}
