import { spawn } from 'node:child_process';
import * as path from 'node:path';

export class UserError extends Error {}
export class Cancelled extends Error {}
export class GitError extends UserError {
  constructor(public readonly code: number, message: string) { super(message); }
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Cancelled();
}

export function checkOid(id: string): string {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) throw new UserError('提交或对象 ID 无效。');
  return id;
}

/** Git paths are relative to the worktree and use "/" on every platform. */
export function gitPath(root: string, file: string): string {
  const relative = path.relative(root, file);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new UserError('所选路径不属于当前仓库。');
  }
  return relative.split(path.sep).join('/');
}

export function checkPath(file: string): string {
  if (file.includes('\0') || file.startsWith('/') || file.split('/').includes('..') ||
      (process.platform === 'win32' && /[\\:]/.test(file))) throw new UserError('仓库路径无效。');
  return file;
}

interface RunOptions {
  signal?: AbortSignal;
  input?: string | Buffer;
  maxBytes?: number;
  timeout?: number;
  indexFile?: string;
  commitGuard?: { branch: string; head: string; tree: string };
  write?: boolean;
  allow?: number[];
  /** Return false once the caller has the requested prefix of a read-only result. */
  onChunk?: (chunk: Buffer) => boolean;
}

// A cancelled query waiting in the queue never starts a subprocess.
class Slots {
  private available = 4;
  private queue: Array<() => void> = [];

  async take(signal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(start), 1);
        reject(new Cancelled());
      };
      this.queue.push(start);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.available++;
  }
}

const slots = new Slots();

export class Git {
  constructor(readonly root: string, readonly executable = 'git') {}

  async raw(args: string[], options: RunOptions = {}): Promise<Buffer> {
    await slots.take(options.signal);
    try {
      checkAbort(options.signal);
      return await this.run(args, options);
    } finally {
      slots.release();
    }
  }

  async text(args: string[], options?: RunOptions): Promise<string> {
    return (await this.raw(args, options)).toString('utf8').replace(/\r?\n$/, '');
  }

  private run(args: string[], options: RunOptions): Promise<Buffer> {
    const { signal, input, maxBytes = 16 * 1024 * 1024 } = options;
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    // A host launched from a Git hook must not inherit a different repository or index.
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
    if (!options.write) env.GIT_OPTIONAL_LOCKS = '0';
    if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile;
    if (options.commitGuard) {
      // Git invokes its editor after reading HEAD and running pre-commit. Check
      // the approved parent and temporary tree inside that same commit process.
      // The command is fixed. Ref names and IDs are data, never shell syntax.
      const { branch, head, tree } = options.commitGuard;
      env.GITLUME_REF = branch ? 'refs/heads/' + branch : '';
      env.GITLUME_HEAD = head;
      env.GITLUME_TREE = tree;
      env.GIT_EDITOR = 'test "$(git symbolic-ref --quiet HEAD)" = "$GITLUME_REF" && ' +
        'test "$(git rev-parse --verify --quiet HEAD)" = "$GITLUME_HEAD" && ' +
        'test "$(git write-tree)" = "$GITLUME_TREE" && :';
    }

    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, [
        '--no-pager', '--literal-pathspecs', '-c', 'core.quotepath=false',
        '-c', 'log.showSignature=false', '-c', 'color.ui=false', ...args,
      ], { cwd: this.root, env, windowsHide: true, shell: false, stdio: 'pipe' });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let stderr = '';
      let finishedEarly = false;
      let failure: Error | undefined;
      const stop = (error: Error) => {
        if (failure) return;
        failure = error;
        child.kill();
      };
      const abort = () => stop(new Cancelled());
      const timeout = options.timeout ?? 60_000;
      const timer = timeout > 0 ? setTimeout(() => stop(new UserError('Git 查询超时，请缩小范围后重试。')), timeout) : undefined;
      signal?.addEventListener('abort', abort, { once: true });
      child.on('error', () => stop(new UserError('无法启动 Git，请检查本机 Git 和工作目录。')));
      child.stdin.on('error', () => { /* A short read can close stdin before the sender. */ });
      child.stdout.on('data', (chunk: Buffer) => {
        if (failure || finishedEarly) return;
        if (options.onChunk) {
          try {
            if (!options.onChunk(chunk)) {
              finishedEarly = true;
              child.kill();
            }
          } catch (error) {
            stop(error instanceof Error ? error : new UserError('读取 Git 输出失败。'));
          }
          return;
        }
        bytes += chunk.length;
        if (bytes > maxBytes) stop(new UserError('Git 输出超出大小限制，请缩小范围。'));
        else chunks.push(chunk);
      });
      // Do not propagate raw stderr (remote URLs, user data or hook output).
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 2048) stderr += chunk.toString('utf8');
      });
      child.on('close', code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (failure) return reject(failure);
        if (!finishedEarly && code !== 0 && !options.allow?.includes(code ?? -1)) {
          let message = 'Git 操作失败，请检查仓库状态和对象是否可用。';
          if (/not a git repository/.test(stderr)) message = '该路径不属于 Git 仓库。';
          else if (/bad object|missing blob|not a valid object|could not read|promisor|invalid object/i.test(stderr)) {
            message = '本地缺少历史对象，请获取完整历史后刷新。';
          } else if (/no such path|does not have any commits|unknown revision|no such ref/i.test(stderr)) {
            message = '找不到对应的提交或路径，请刷新后重试。';
          }
          return reject(new GitError(code ?? -1, message));
        }
        resolve(Buffer.concat(chunks));
      });
      child.stdin.end(input);
    });
  }

  async head(signal?: AbortSignal): Promise<string> {
    return this.text(['rev-parse', '--verify', '--quiet', 'HEAD'], { allow: [1], signal });
  }

  async branch(signal?: AbortSignal): Promise<string> {
    const ref = await this.text(['symbolic-ref', '--quiet', 'HEAD'], { allow: [1], signal });
    return ref.replace(/^refs\/heads\//, '');
  }
}
