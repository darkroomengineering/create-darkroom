import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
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

describe('snapshotTree', () => {
  let projectPath: string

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

  test('is stable while nothing changes', () => {
    const first = snapshotTree(projectPath)
    expect(first).toMatch(/^[0-9a-f]{40,64}$/)
    expect(snapshotTree(projectPath)).toBe(first)
  })

  test('leaves the repo index untouched', () => {
    git(projectPath, 'add', 'keep.txt')
    const indexPath = join(projectPath, '.git', 'index')
    const indexBefore = readFileSync(indexPath)
    const stagedBefore = git(projectPath, 'ls-files', '-s')
    writeFileSync(join(projectPath, 'new.txt'), 'new')
    expect(snapshotTree(projectPath)).toBeDefined()
    expect(readFileSync(indexPath).equals(indexBefore)).toBe(true)
    expect(git(projectPath, 'ls-files', '-s')).toBe(stagedBefore)
  })

  test('ignores gitignored files', () => {
    const before = snapshotTree(projectPath)
    mkdirSync(join(projectPath, 'node_modules'))
    writeFileSync(join(projectPath, 'node_modules', 'dep.js'), 'x')
    expect(snapshotTree(projectPath)).toBe(before)
  })

  test('ignores the contents of ignored directories', () => {
    mkdirSync(join(projectPath, 'node_modules'))
    writeFileSync(join(projectPath, 'node_modules', 'dep.js'), 'v1')
    const before = snapshotTree(projectPath)
    writeFileSync(join(projectPath, 'node_modules', 'dep.js'), 'v2')
    expect(snapshotTree(projectPath)).toBe(before)
  })

  describe('an ignored file', () => {
    const dotenv = (dir: string) => join(dir, '.env')

    test('counts as changed when setup creates it', () => {
      const before = snapshotTree(projectPath)
      writeFileSync(dotenv(projectPath), 'KEY=1\n')
      expect(snapshotTree(projectPath)).not.toBe(before)
    })

    test('counts as changed when setup edits it', () => {
      writeFileSync(dotenv(projectPath), 'KEY=1\n')
      const before = snapshotTree(projectPath)
      writeFileSync(dotenv(projectPath), 'KEY=2\n')
      expect(snapshotTree(projectPath)).not.toBe(before)
    })

    test('counts as changed when setup deletes it', () => {
      writeFileSync(dotenv(projectPath), 'KEY=1\n')
      const before = snapshotTree(projectPath)
      rmSync(dotenv(projectPath))
      expect(snapshotTree(projectPath)).not.toBe(before)
    })

    test('counts as changed when it sits in a nested directory', () => {
      mkdirSync(join(projectPath, 'sub'))
      writeFileSync(join(projectPath, 'sub', '.env'), 'KEY=1\n')
      const before = snapshotTree(projectPath)
      writeFileSync(join(projectPath, 'sub', '.env'), 'KEY=2\n')
      expect(snapshotTree(projectPath)).not.toBe(before)
    })

    test('with a glob character in its name is read literally', () => {
      writeFileSync(
        join(projectPath, '.gitignore'),
        'node_modules/\n.env\n*.log\n',
      )
      writeFileSync(join(projectPath, '[a]*.log'), 'one')
      const before = snapshotTree(projectPath)
      writeFileSync(join(projectPath, '[a]*.log'), 'two')
      expect(snapshotTree(projectPath)).not.toBe(before)
    })
  })

  test('writes no objects into the clone', () => {
    commitAll()
    const objectsBefore = git(projectPath, 'count-objects', '-v')
    writeFileSync(join(projectPath, 'untracked.txt'), 'secret untracked\n')
    writeFileSync(join(projectPath, '.env'), 'KEY=1\n')
    writeFileSync(join(projectPath, 'keep.txt'), 'edited\n')
    expect(snapshotTree(projectPath)).toMatch(/^[0-9a-f]{40,64}$/)
    expect(git(projectPath, 'count-objects', '-v')).toBe(objectsBefore)
    // The blob is not recoverable from the clone either.
    const blob = git(projectPath, 'hash-object', 'untracked.txt').trim()
    expect(
      spawnSync('git', ['cat-file', '-e', blob], { cwd: projectPath }).status,
    ).not.toBe(0)
  })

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
  ]

  test.each(mutations)('changes after %s', (_label, mutate) => {
    const before = snapshotTree(projectPath)
    mutate(projectPath)
    expect(snapshotTree(projectPath)).not.toBe(before)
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

  test('changes when a file that already differs from HEAD is edited again', () => {
    commitAll()
    writeFileSync(join(projectPath, 'package.json'), '{"name":"a"}\n')
    const before = snapshotTree(projectPath)
    writeFileSync(join(projectPath, 'package.json'), '{"name":"b"}\n')
    expect(snapshotTree(projectPath)).not.toBe(before)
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
      const before = snapshotTree(projectPath)
      writeFileSync(join(projectPath, 'generated.txt'), 'v2\n')
      expect(snapshotTree(projectPath)).not.toBe(before)
    })

    test('counts as changed when deleted', () => {
      const before = snapshotTree(projectPath)
      rmSync(join(projectPath, 'generated.txt'))
      expect(snapshotTree(projectPath)).not.toBe(before)
    })
  })

  test('works in a repository with no commits and no index file yet', () => {
    expect(existsSync(join(projectPath, '.git', 'index'))).toBe(false)
    expect(snapshotTree(projectPath)).toMatch(/^[0-9a-f]{40,64}$/)
  })

  test('is undefined, not a throw, when the scratch directory cannot be created', () => {
    const saved = process.env.TMPDIR
    process.env.TMPDIR = join(projectPath, 'does-not-exist')
    try {
      expect(snapshotTree(projectPath)).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = saved
    }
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
