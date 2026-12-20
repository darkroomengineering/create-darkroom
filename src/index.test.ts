import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  createSnapshotter,
  decodePathList,
  isSafeRelativePath,
  parseArgs,
  personalizePackageJson,
  setupFailureMessage,
  snapshotTree,
} from './index.js'

describe('parseArgs', () => {
  test('defaults with no arguments', () => {
    expect(parseArgs([])).toEqual({
      name: undefined,
      starter: undefined,
      ref: 'main',
      preset: undefined,
      keep: undefined,
      cleanHomepage: false,
      skipSetup: false,
      skipInstall: false,
    })
  })

  test('reads value flags', () => {
    const args = parseArgs([
      'app',
      '--starter',
      'satus',
      '--ref',
      'v2.0.1',
      '--preset',
      'editorial',
    ])
    expect(args).toMatchObject({
      name: 'app',
      starter: 'satus',
      ref: 'v2.0.1',
      preset: 'editorial',
    })
  })

  test('reads boolean flags', () => {
    const args = parseArgs([
      '--clean-homepage',
      '--skip-setup',
      '--skip-install',
    ])
    expect(args).toMatchObject({
      cleanHomepage: true,
      skipSetup: true,
      skipInstall: true,
    })
  })

  test('accepts an empty --keep as the lean build', () => {
    expect(parseArgs(['--keep', '']).keep).toBe('')
  })

  test('accepts a comma-separated --keep', () => {
    expect(parseArgs(['--keep', 'sanity,webgl']).keep).toBe('sanity,webgl')
  })

  test('order of flags does not matter', () => {
    expect(parseArgs(['--starter', 'novus', 'app'])).toMatchObject({
      name: 'app',
      starter: 'novus',
    })
  })

  const rejections: [label: string, argv: string[], message: string][] = [
    ['unknown flag', ['--bogus'], 'Unknown flag: --bogus'],
    ['missing value', ['--ref'], '--ref requires a value'],
    [
      'value swallowed by the next flag',
      ['--ref', '--skip-install'],
      '--ref requires a value',
    ],
    [
      'unknown starter',
      ['--starter', 'nextjs'],
      'Unknown starter "nextjs" — expected satus or novus',
    ],
    [
      'preset and keep together',
      ['--preset', 'studio', '--keep', 'sanity'],
      '--preset and --keep are mutually exclusive',
    ],
    [
      'two positionals',
      ['one', 'two'],
      'Expected one project name, got: one, two',
    ],
  ]

  test.each(rejections)('rejects %s', (_label, argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message)
  })
})

describe('personalizePackageJson', () => {
  let projectPath: string
  let pkgPath: string

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'create-darkroom-manifest-'))
    pkgPath = join(projectPath, 'package.json')
  })

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true })
  })

  test.each([
    {},
    { description: 'Starter copy' },
    { private: false },
    { description: 'Starter copy', private: false },
  ])('personalizes existing or missing metadata: %j', (metadata) => {
    const preserved = {
      license: 'MIT',
      scripts: { build: 'next build' },
      dependencies: { next: '16.3.4' },
      custom: { enabled: true },
    }
    writeFileSync(
      pkgPath,
      JSON.stringify({
        ...preserved,
        ...metadata,
        name: 'satus',
        version: '9.0.0',
      }),
    )

    personalizePackageJson(projectPath, 'my-project')

    const contents = readFileSync(pkgPath, 'utf8')
    const pkg: unknown = JSON.parse(contents)
    expect(pkg).toEqual({
      name: 'my-project',
      version: '0.1.0',
      private: true,
      description: '',
      ...preserved,
    })
    expect(
      contents.startsWith(
        '{\n  "name": "my-project",\n  "version": "0.1.0",\n  "private": true,\n  "description": "",\n',
      ),
    ).toBe(true)
    expect(contents.endsWith('\n')).toBe(true)
  })

  test.each(['null', '[]', '"starter"'])(
    'rejects a non-object manifest: %s',
    (contents) => {
      writeFileSync(pkgPath, contents)
      expect(() => personalizePackageJson(projectPath, 'my-project')).toThrow(
        'Starter package.json must contain an object',
      )
      expect(readFileSync(pkgPath, 'utf8')).toBe(contents)
    },
  )
})

/** Run git in `cwd` and fail the test on a nonzero exit, so setup steps cannot silently no-op. */
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  expect(result.status, `git ${args.join(' ')}: ${result.stderr}`).toBe(0)
  return result.stdout
}

const SNAPSHOT_FORMAT = /^[0-9a-f]{64}$/

/** True when this platform keeps `mode` (a chmod(1) octal string) on a file it was set on. */
function specialBitLands(mode: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'create-darkroom-mode-'))
  try {
    const file = join(dir, 'probe')
    writeFileSync(file, 'probe\n')
    return (
      spawnSync('chmod', [mode, file]).status === 0 &&
      (statSync(file).mode & 0o7777) === Number.parseInt(mode, 8)
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('snapshotTree', () => {
  let projectPath: string

  /** Snapshot and require a real value, so a comparison cannot pass on `undefined`. */
  function snap(dir = projectPath): string {
    const value = snapshotTree(dir)
    expect(value).toMatch(SNAPSHOT_FORMAT)
    return value as string
  }

  /** Take a snapshot, apply `mutate`, take another, and require both to be valid. */
  function around(mutate: () => void): [before: string, after: string] {
    const before = snap()
    mutate()
    return [before, snap()]
  }

  /** Run `snapshotTree` in a child process so a blocking read fails the test instead of hanging it. */
  function snapshotInChild(dir: string, gitTimeoutMs?: number) {
    return spawnSync(
      process.execPath,
      [
        '-e',
        `import { snapshotTree } from ${JSON.stringify(resolve(import.meta.dir, 'index.ts'))}; const ms = process.env.GIT_TIMEOUT_MS; console.log(String(snapshotTree(process.env.SNAPSHOT_DIR, ms === undefined ? undefined : Number(ms))))`,
      ],
      {
        env: {
          ...process.env,
          SNAPSHOT_DIR: dir,
          ...(gitTimeoutMs === undefined
            ? {}
            : { GIT_TIMEOUT_MS: String(gitTimeoutMs) }),
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
  }

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'create-darkroom-snapshot-'))
    git(projectPath, 'init', '--quiet')
    writeFileSync(join(projectPath, '.gitignore'), 'node_modules/\n.env\n')
    writeFileSync(join(projectPath, 'package.json'), '{}\n')
    writeFileSync(join(projectPath, 'keep.txt'), 'keep\n')
  })

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true })
  })

  function commitAll(): void {
    git(projectPath, 'add', '-A')
    git(
      projectPath,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '-m',
      'init',
      '--no-gpg-sign',
    )
    expect(git(projectPath, 'rev-parse', '--verify', 'HEAD').trim()).toMatch(
      /^[0-9a-f]{40,64}$/,
    )
  }

  test('is stable while nothing changes', () => {
    expect(snap()).toBe(snap())
  })

  test('leaves the repo index untouched', () => {
    git(projectPath, 'add', 'keep.txt')
    const indexPath = join(projectPath, '.git', 'index')
    const indexBefore = readFileSync(indexPath)
    const stagedBefore = git(projectPath, 'ls-files', '-s')
    writeFileSync(join(projectPath, 'new.txt'), 'new')
    snap()
    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true)
    expect(git(projectPath, 'ls-files', '-s')).toBe(stagedBefore)
  })

  test('writes no objects into the clone', () => {
    commitAll()
    const objectsBefore = git(projectPath, 'count-objects', '-v')
    writeFileSync(join(projectPath, 'untracked.txt'), 'secret untracked\n')
    writeFileSync(join(projectPath, '.env'), 'KEY=1\n')
    writeFileSync(join(projectPath, 'keep.txt'), 'edited\n')
    snap()
    expect(git(projectPath, 'count-objects', '-v')).toBe(objectsBefore)
    // The blob is not recoverable from the clone either.
    const blob = git(projectPath, 'hash-object', 'untracked.txt').trim()
    expect(
      spawnSync('git', ['cat-file', '-e', blob], { cwd: projectPath }).status,
    ).not.toBe(0)
  })

  test('runs no clean filter and writes nothing outside the clone', () => {
    const marker = join(
      projectPath,
      '..',
      `${basename(projectPath)}-filter-ran`,
    )
    git(projectPath, 'config', 'filter.probe.clean', `cat; touch '${marker}'`)
    writeFileSync(join(projectPath, '.gitattributes'), '* filter=probe\n')
    writeFileSync(join(projectPath, '.env'), 'KEY=1\n')
    writeFileSync(join(projectPath, 'untracked.txt'), 'untracked\n')
    git(projectPath, 'add', 'keep.txt')
    try {
      // Control: git itself runs the probe when it stages a file.
      expect(existsSync(marker)).toBe(true)
      rmSync(marker)

      snap()
      expect(existsSync(marker)).toBe(false)
    } finally {
      rmSync(marker, { force: true })
    }
  })

  test('ignores the contents of ignored directories', () => {
    mkdirSync(join(projectPath, 'node_modules'))
    writeFileSync(join(projectPath, 'node_modules', 'dep.js'), 'v1')
    const [before, after] = around(() =>
      writeFileSync(join(projectPath, 'node_modules', 'dep.js'), 'v2'),
    )
    expect(after).toBe(before)
  })

  describe('an ignored file', () => {
    const dotenv = (dir: string) => join(dir, '.env')

    test('counts as changed when setup creates it', () => {
      const [before, after] = around(() =>
        writeFileSync(dotenv(projectPath), 'KEY=1\n'),
      )
      expect(after).not.toBe(before)
    })

    test('counts as changed when setup edits it', () => {
      writeFileSync(dotenv(projectPath), 'KEY=1\n')
      const [before, after] = around(() =>
        writeFileSync(dotenv(projectPath), 'KEY=2\n'),
      )
      expect(after).not.toBe(before)
    })

    test('counts as changed when setup deletes it', () => {
      writeFileSync(dotenv(projectPath), 'KEY=1\n')
      const [before, after] = around(() => rmSync(dotenv(projectPath)))
      expect(after).not.toBe(before)
    })

    test('counts as changed when it sits in a nested directory', () => {
      mkdirSync(join(projectPath, 'sub'))
      writeFileSync(join(projectPath, 'sub', '.env'), 'KEY=1\n')
      const [before, after] = around(() =>
        writeFileSync(join(projectPath, 'sub', '.env'), 'KEY=2\n'),
      )
      expect(after).not.toBe(before)
    })

    test('with a glob character in its name is read literally', () => {
      writeFileSync(
        join(projectPath, '.gitignore'),
        'node_modules/\n.env\n*.log\n',
      )
      writeFileSync(join(projectPath, '[a]*.log'), 'one')
      const [before, after] = around(() =>
        writeFileSync(join(projectPath, '[a]*.log'), 'two'),
      )
      expect(after).not.toBe(before)
    })
  })

  describe('changes after', () => {
    const mutations: [label: string, mutate: (dir: string) => void][] = [
      [
        'an edited file',
        (dir) => writeFileSync(join(dir, 'keep.txt'), 'edited\n'),
      ],
      ['a deleted file', (dir) => rmSync(join(dir, 'keep.txt'))],
      [
        'a new untracked file',
        (dir) => writeFileSync(join(dir, 'new.txt'), 'new'),
      ],
      ['a mode change', (dir) => chmodSync(join(dir, 'keep.txt'), 0o755)],
      ['a permission change', (dir) => chmodSync(join(dir, 'keep.txt'), 0o600)],
    ]

    test.each(mutations)('%s', (_label, mutate) => {
      const [before, after] = around(() => mutate(projectPath))
      expect(after).not.toBe(before)
    })

    // These bits go through chmod(1): Bun 1.3.x's chmodSync drops setuid,
    // setgid and sticky (it keeps only 0o777), so the bit never lands there. A
    // platform that still drops the bit, such as a nosuid mount, skips the case
    // instead of passing or failing on a bit that was never set.
    describe.each([
      ['a setuid bit', '4644'],
      ['a setgid bit', '2644'],
    ])('%s', (_label, mode) => {
      const bitLands = specialBitLands(mode)
      test.skipIf(!bitLands)('changes the digest', () => {
        const target = join(projectPath, 'keep.txt')
        const before = snap()
        expect(spawnSync('chmod', [mode, target]).status).toBe(0)
        expect(statSync(target).mode & 0o7777).toBe(Number.parseInt(mode, 8))
        expect(snap()).not.toBe(before)
      })
    })

    test('a symlink retarget', () => {
      symlinkSync('keep.txt', join(projectPath, 'link'))
      const [before, after] = around(() => {
        rmSync(join(projectPath, 'link'))
        symlinkSync('package.json', join(projectPath, 'link'))
      })
      expect(after).not.toBe(before)
    })

    test('a dangling symlink retarget', () => {
      symlinkSync('missing-one', join(projectPath, 'link'))
      const [before, after] = around(() => {
        rmSync(join(projectPath, 'link'))
        symlinkSync('missing-two', join(projectPath, 'link'))
      })
      expect(after).not.toBe(before)
    })

    test('a file edited again that already differs from HEAD', () => {
      commitAll()
      writeFileSync(join(projectPath, 'package.json'), '{"name":"a"}\n')
      const [before, after] = around(() =>
        writeFileSync(join(projectPath, 'package.json'), '{"name":"b"}\n'),
      )
      expect(after).not.toBe(before)
    })
  })

  describe('a tracked file that a .gitignore rule matches', () => {
    beforeEach(() => {
      writeFileSync(join(projectPath, 'generated.txt'), 'v1\n')
      commitAll()
      writeFileSync(
        join(projectPath, '.gitignore'),
        'node_modules/\ngenerated.txt\n',
      )
      // Still tracked: the rule only hides it from untracked listings.
      expect(git(projectPath, 'ls-files', 'generated.txt').trim()).toBe(
        'generated.txt',
      )
    })

    test('counts as changed when edited', () => {
      const [before, after] = around(() =>
        writeFileSync(join(projectPath, 'generated.txt'), 'v2\n'),
      )
      expect(after).not.toBe(before)
    })

    test('counts as changed when deleted', () => {
      const [before, after] = around(() =>
        rmSync(join(projectPath, 'generated.txt')),
      )
      expect(after).not.toBe(before)
    })
  })

  describe('does not read through a symlinked ancestor', () => {
    let outside: string

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), 'create-darkroom-outside-'))
      mkdirSync(join(projectPath, 'sub'))
      writeFileSync(join(projectPath, 'sub', 'a.txt'), 'inside\n')
      commitAll()
    })

    afterEach(() => {
      rmSync(outside, { recursive: true, force: true })
    })

    test('a tracked directory replaced by a symlink gives undefined', () => {
      writeFileSync(join(outside, 'a.txt'), 'outside\n')
      rmSync(join(projectPath, 'sub'), { recursive: true })
      symlinkSync(outside, join(projectPath, 'sub'))
      expect(git(projectPath, 'ls-files', 'sub/a.txt').trim()).toBe('sub/a.txt')
      expect(snapshotTree(projectPath)).toBeUndefined()
    })

    test('nothing outside the clone is opened (a FIFO there would block)', () => {
      expect(spawnSync('mkfifo', [join(outside, 'a.txt')]).status).toBe(0)
      rmSync(join(projectPath, 'sub'), { recursive: true })
      symlinkSync(outside, join(projectPath, 'sub'))
      const result = snapshotInChild(projectPath)
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout.trim()).toBe('undefined')
    })

    test('a deeper symlinked ancestor is caught too', () => {
      mkdirSync(join(projectPath, 'sub', 'deep'))
      writeFileSync(join(projectPath, 'sub', 'deep', 'b.txt'), 'deep\n')
      git(projectPath, 'add', '-A')
      rmSync(join(projectPath, 'sub', 'deep'), { recursive: true })
      symlinkSync(outside, join(projectPath, 'sub', 'deep'))
      expect(snapshotTree(projectPath)).toBeUndefined()
    })

    test('a removed tracked directory is just missing files', () => {
      const [before, after] = around(() =>
        rmSync(join(projectPath, 'sub'), { recursive: true }),
      )
      expect(after).not.toBe(before)
    })

    test('a tracked directory replaced by a file is just missing files', () => {
      const [before, after] = around(() => {
        rmSync(join(projectPath, 'sub'), { recursive: true })
        writeFileSync(join(projectPath, 'sub'), 'now a file\n')
      })
      expect(after).not.toBe(before)
    })

    test('a symlinked project root is fine', () => {
      const link = join(outside, 'clone-link')
      symlinkSync(projectPath, link)
      expect(snap(link)).toBe(snap())
    })
  })

  test('a tracked file replaced by a FIFO is recorded, not opened', () => {
    // Git never lists an untracked FIFO, so it has to replace a tracked file.
    commitAll()
    rmSync(join(projectPath, 'keep.txt'))
    expect(spawnSync('mkfifo', [join(projectPath, 'keep.txt')]).status).toBe(0)
    const result = snapshotInChild(projectPath)
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toMatch(SNAPSHOT_FORMAT)
  })

  test('a FIFO at .gitignore ends in undefined within the git timeout', () => {
    // Git reads ignore rules before any non-blocking open applies.
    rmSync(join(projectPath, '.gitignore'))
    expect(spawnSync('mkfifo', [join(projectPath, '.gitignore')]).status).toBe(
      0,
    )
    const started = Date.now()
    const result = snapshotInChild(projectPath, 500)
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('undefined')
    expect(Date.now() - started).toBeLessThan(8_000)
  })

  describe('the project root is pinned', () => {
    let other: string
    let moved: string

    beforeEach(() => {
      other = mkdtempSync(join(tmpdir(), 'create-darkroom-other-'))
      moved = `${projectPath}-moved`
      git(other, 'init', '--quiet')
      writeFileSync(join(other, 'unrelated.txt'), 'unrelated\n')
    })

    afterEach(() => {
      rmSync(other, { recursive: true, force: true })
      rmSync(moved, { recursive: true, force: true })
    })

    test('stays valid while the root is untouched', () => {
      const snapshot = createSnapshotter(projectPath)
      const first = snapshot()
      expect(first).toMatch(SNAPSHOT_FORMAT)
      expect(snapshot()).toBe(first as string)
    })

    test('a clone swapped for a symlink to another repo gives undefined', () => {
      const snapshot = createSnapshotter(projectPath)
      expect(snapshot()).toMatch(SNAPSHOT_FORMAT)
      renameSync(projectPath, moved)
      symlinkSync(other, projectPath)
      // The other repo is a valid git tree, so only the pin can refuse it.
      expect(snapshotTree(projectPath)).toMatch(SNAPSHOT_FORMAT)
      expect(snapshot()).toBeUndefined()
    })

    test('a clone replaced by a fresh directory at the same path gives undefined', () => {
      const snapshot = createSnapshotter(projectPath)
      expect(snapshot()).toMatch(SNAPSHOT_FORMAT)
      renameSync(projectPath, moved)
      mkdirSync(projectPath)
      git(projectPath, 'init', '--quiet')
      expect(snapshot()).toBeUndefined()
    })

    test('a root that is missing when the snapshotter is created gives undefined', () => {
      expect(createSnapshotter(join(projectPath, 'nope'))()).toBeUndefined()
    })
  })

  describe('a directory named U+FEFF followed by ".."', () => {
    // The decoder only drops a BOM at the start of the whole listing, so the
    // BOM path has to be the first entry: this repo holds nothing else.
    let privateParent: string
    let bomRepo: string
    let sentinel: string
    const name = 'bom-sentinel.txt'

    beforeEach(() => {
      // A private parent holds both the repo and the sentinel, so nothing is
      // written into the shared temp directory.
      privateParent = mkdtempSync(join(tmpdir(), 'create-darkroom-bom-'))
      bomRepo = join(privateParent, 'repo')
      mkdirSync(bomRepo)
      git(bomRepo, 'init', '--quiet')
      // The clone's parent holds a file with the same name as the one inside
      // the BOM directory. A decoder that drops the BOM turns
      // "\uFEFF../name" into "../name", which is exactly this file.
      sentinel = join(privateParent, name)
      writeFileSync(sentinel, 'outside v1\n')
      mkdirSync(join(bomRepo, '\uFEFF..'))
      writeFileSync(join(bomRepo, '\uFEFF..', name), 'inside v1\n')
    })

    afterEach(() => {
      rmSync(privateParent, { recursive: true, force: true })
    })

    test('git lists the BOM path as the first entry', () => {
      const listed = spawnSync('git', ['ls-files', '-z', '--others'], {
        cwd: bomRepo,
      }).stdout
      expect(listed.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
    })

    test('the in-clone file is fingerprinted', () => {
      const before = snap(bomRepo)
      writeFileSync(join(bomRepo, '\uFEFF..', name), 'inside v2\n')
      expect(snap(bomRepo)).not.toBe(before)
    })

    test('the file outside the clone is never read', () => {
      const before = snap(bomRepo)
      writeFileSync(sentinel, 'outside v2\n')
      expect(snap(bomRepo)).toBe(before)
    })
  })

  describe('symlink targets', () => {
    function targetSnapshot(bytes: number[]): string {
      const link = join(projectPath, 'bytelink')
      rmSync(link, { force: true })
      symlinkSync(Buffer.from(bytes) as unknown as string, link)
      return snap()
    }

    test('that differ only in invalid UTF-8 bytes fingerprint differently', () => {
      // 0xff and 0xfe both decode to U+FFFD, so a text readlink merges them.
      const one = targetSnapshot([0x61, 0xff])
      const two = targetSnapshot([0x61, 0xfe])
      expect(two).not.toBe(one)
    })
  })

  test('works in a repository with no commits and no index file yet', () => {
    expect(existsSync(join(projectPath, '.git', 'index'))).toBe(false)
    snap()
  })

  test('is undefined when git cannot open a directory in the clone', () => {
    // Skipped as root, where mode 000 is still readable.
    if (process.getuid?.() === 0) return
    const locked = join(projectPath, 'locked')
    mkdirSync(locked)
    writeFileSync(join(locked, 'hidden.txt'), 'hidden\n')
    chmodSync(locked, 0o000)
    try {
      // git warns on stderr and still exits 0; the snapshot must not trust it.
      const listing = spawnSync('git', ['ls-files', '--others'], {
        cwd: projectPath,
        encoding: 'utf8',
      })
      expect(listing.status).toBe(0)
      expect(listing.stderr).toContain('Permission denied')
      expect(snapshotTree(projectPath)).toBeUndefined()
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  test('is undefined, not a throw, when a file cannot be read', () => {
    const locked = join(projectPath, 'keep.txt')
    chmodSync(locked, 0o000)
    try {
      // Skipped as root, where mode 000 is still readable.
      if (process.getuid?.() === 0) return
      expect(snapshotTree(projectPath)).toBeUndefined()
    } finally {
      chmodSync(locked, 0o644)
    }
  })

  test('is undefined, not a throw, when the directory does not exist', () => {
    expect(snapshotTree(join(projectPath, 'does-not-exist'))).toBeUndefined()
  })

  test('is undefined outside a git repository', () => {
    const outside = mkdtempSync(join(tmpdir(), 'create-darkroom-nogit-'))
    try {
      expect(snapshotTree(outside)).toBeUndefined()
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('decodePathList', () => {
  test('splits NUL-separated paths and keeps non-ASCII ones', () => {
    expect(decodePathList(Buffer.from('a.txt\0dir/caf\u00e9.txt\0'))).toEqual([
      'a.txt',
      'dir/caf\u00e9.txt',
    ])
  })

  test('is empty for empty output', () => {
    expect(decodePathList(Buffer.alloc(0))).toEqual([])
  })

  test.each([
    ['a lone continuation byte', [0x61, 0x80, 0x00]],
    ['an invalid start byte', [0x61, 0xff, 0x00]],
    ['a truncated multi-byte sequence', [0x61, 0xe2, 0x82, 0x00]],
  ])(
    'throws on %s instead of merging paths through a replacement character',
    (_label, bytes) => {
      expect(() => decodePathList(Uint8Array.from(bytes))).toThrow()
    },
  )
})

describe('decodePathList and BOM handling', () => {
  test('keeps a leading U+FEFF byte-exact', () => {
    const bytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('../x\0'),
    ])
    const [path] = decodePathList(bytes)
    expect(path).toBe('\uFEFF../x')
    expect(path).not.toBe('../x')
    expect(isSafeRelativePath(path as string)).toBe(true)
  })
})

describe('isSafeRelativePath', () => {
  test.each([
    'a',
    'a/b',
    'dir/caf\u00e9.txt',
    '.env',
    '..foo',
    'a/.b',
    '\uFEFF../x',
  ])('accepts %s', (path) => {
    expect(isSafeRelativePath(path)).toBe(true)
  })

  test.each([
    '../a',
    'a/../b',
    '/abs',
    'a//b',
    './a',
    'a/.',
    'a/..',
    '..',
    '.',
    '',
  ])('rejects %j', (path) => {
    expect(isSafeRelativePath(path)).toBe(false)
  })
})

describe('setupFailureMessage', () => {
  test('reports only what was checked when the snapshots match', () => {
    const message = setupFailureMessage('abc', 'abc', 'my-project')
    expect(message).toBe(
      'setup:project failed. create-darkroom detected no changes in the files it checked. Follow any recovery steps printed above before re-running `bun run setup:project` in my-project',
    )
    expect(message).not.toContain('intact')
  })

  test('points at any printed recovery steps when the snapshots differ', () => {
    const message = setupFailureMessage('abc', 'def', 'my-project')
    expect(message).toBe(
      'setup:project failed after changing files in my-project. Follow any recovery steps printed above before re-running it',
    )
    expect(message).not.toContain('intact')
  })

  test.each([
    [undefined, 'abc'],
    ['abc', undefined],
    [undefined, undefined],
  ])(
    'says it cannot tell when a snapshot is missing (%s, %s)',
    (before, after) => {
      const message = setupFailureMessage(before, after, 'my-project')
      expect(message).toBe(
        'setup:project failed and create-darkroom could not tell whether it changed files in my-project. Check `git status` and any recovery steps printed above before re-running it',
      )
      expect(message).not.toContain('intact')
    },
  )
})
