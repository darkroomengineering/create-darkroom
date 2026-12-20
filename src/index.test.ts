import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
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

describe('snapshotTree', () => {
  let projectPath: string

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'create-darkroom-snapshot-'))
    spawnSync('git', ['init', '--quiet'], { cwd: projectPath })
    writeFileSync(join(projectPath, '.gitignore'), 'node_modules/\n')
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
    snapshotTree(projectPath)
    const staged = spawnSync('git', ['diff', '--cached', '--name-only'], {
      cwd: projectPath,
      encoding: 'utf8',
    })
    expect(staged.stdout).toBe('')
  })

  test('ignores gitignored files', () => {
    const before = snapshotTree(projectPath)
    mkdirSync(join(projectPath, 'node_modules'))
    writeFileSync(join(projectPath, 'node_modules', 'dep.js'), 'x')
    expect(snapshotTree(projectPath)).toBe(before)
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

  test('changes when a file that already differs from HEAD is edited again', () => {
    spawnSync('git', ['add', '-A'], { cwd: projectPath })
    spawnSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        'commit',
        '-q',
        '-m',
        'init',
        '--no-gpg-sign',
      ],
      { cwd: projectPath },
    )
    writeFileSync(join(projectPath, 'package.json'), '{"name":"a"}\n')
    const before = snapshotTree(projectPath)
    writeFileSync(join(projectPath, 'package.json'), '{"name":"b"}\n')
    expect(snapshotTree(projectPath)).not.toBe(before)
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
  test('says no files changed when the snapshots match', () => {
    const message = setupFailureMessage('abc', 'abc', 'my-project')
    expect(message).toBe(
      'setup:project failed before changing any files. Re-run `bun run setup:project` in my-project',
    )
    expect(message).not.toContain('intact')
  })

  test('points at the printed recovery steps when the snapshots differ', () => {
    const message = setupFailureMessage('abc', 'def', 'my-project')
    expect(message).toBe(
      'setup:project failed after changing files in my-project. Follow the recovery steps it printed above before re-running it',
    )
    expect(message).not.toContain('intact')
  })

  test.each([
    [undefined, 'abc'],
    ['abc', undefined],
    [undefined, undefined],
  ])('treats a missing snapshot (%s, %s) as changed', (before, after) => {
    expect(setupFailureMessage(before, after, 'my-project')).toContain(
      'after changing files',
    )
  })
})
