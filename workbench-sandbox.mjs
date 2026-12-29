import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

// Sent as fixed code, with the file snapshot as JSON on stdin. No host mounts.
async function insideContainer() {
  const fs = require('node:fs')
  const path = require('node:path')
  const { run } = require('node:test')
  const { files, tests } = JSON.parse(fs.readFileSync(0, 'utf8'))
  fs.mkdirSync('/tmp/project')
  process.chdir('/tmp/project')
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content, { flag: 'wx', mode: 0o400 })
  }
  const results = []
  // The test runner inherits execArgv. Never re-run this stdin bootstrap in the child.
  process.execArgv.length = 0
  const stream = run({
    files: tests.map(file => path.resolve(file)), concurrency: 1, timeout: 10000,
    execArgv: ['--permission', '--allow-fs-read=/tmp/project']
  })
  for await (const { type, data } of stream) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    const { name, file, line, column, nesting, details } = data
    const error = details.error?.cause ?? details.error
    results.push({
      id: JSON.stringify([file, line, column, nesting, name]),
      file: path.relative(process.cwd(), file || ''), name,
      status: data.skip || data.todo ? 'skip' : type === 'test:pass' ? 'pass' : 'fail',
      error: error ? String(error.stack || error).slice(0, 800) : ''
    })
    if (results.length > 500) throw Error('Too many tests for Workbench')
  }
  process.stdout.write(JSON.stringify(results))
}

export function dockerTests(project) {
  const endpoint = process.env.DOCKER_HOST || spawnSync('docker',
    ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
    { encoding: 'utf8', timeout: 8000, windowsHide: true }).stdout?.trim()
  if (!/^(unix|npipe):\/\//.test(endpoint || ''))
    throw Error('Workbench needs a local Docker engine. Check docker context and Docker Desktop.')
  const name = 'forge-' + randomUUID()
  const args = ['--host', endpoint, 'run', '--rm', '--name', name, '-i', '--pull=never',
    '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=64', '--memory=384m', '--cpus=1', '--user=1000:1000',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777',
    'node:22-alpine', 'node', '-e', '(' + insideContainer.toString() + ')()']
  const input = JSON.stringify({ files: [...project.files], tests: project.tests })
  const child = spawnSync('docker', args, {
    input, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024
  })
  if (child.error) {
    spawnSync('docker', ['--host', endpoint, 'rm', '-f', name], { timeout: 5000, windowsHide: true })
    throw Error('Sandbox stopped: ' + child.error.message)
  }
  if (child.status !== 0)
    throw Error('Sandbox failed. Check Docker and docker pull node:22-alpine. ' + child.stderr.slice(0, 500))
  const results = JSON.parse(child.stdout)
  if (results.some(row => row.name === '/tmp/project/' + row.file))
    throw Error('A test file did not complete. Check imports, permissions and test timeouts.')
  if (!results.length || !project.tests.every(file => results.some(row => row.file === file)))
    throw Error('Expected named node:test cases in each test file')
  if (new Set(results.map(r => r.id)).size !== results.length)
    throw Error('Ambiguous test names. Use distinct names for each case.')
  return results
}
