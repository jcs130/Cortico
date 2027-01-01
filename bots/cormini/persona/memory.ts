/**
 * 文件式工作区记忆：路径检查、文件读写、遍历、检索、二进制附件和 Git 历史。
 * Persona 提供权限、虚拟文件、前缀渲染及清除策略；工具定义在 workspaceTools.ts。
 */
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize as pathNormalize, relative, resolve, sep } from 'node:path';
import { MEM_SCHEME, mimeOfHandle } from 'cortico/core/blobs.ts';
import { retryBusy } from 'cortico/core/fs-busy.ts';
import type { BlobStore } from 'cortico/core/types.ts';
import { SYSTEM_TIMEZONE, decodeText, isUtf16Le, nowIso, readTextFile } from 'cortico/core/util.ts';
import { WorkspaceGit } from './workspaceGit.ts';

/** 工作区层的可预期错误(路径逃逸、文件不存在等),消息可直接作为 tool result */
export class WorkspaceError extends Error {}

/** 二进制工件落在工作区的哪个子目录(不带目录的名字提示进这里) */
export const BLOBS_DIR = 'blobs/';

/** `list_files` 对非指定目录的每个子目录最多列这么多项;余下折叠成一行计数。 */
export const LIST_DIR_CAP = 10;

/** 工作区相对路径 → `mem:` 句柄;路径统一用 `/`。 */
export function memHandle(rel: string): string {
  return `${MEM_SCHEME}${rel.split(sep).join('/')}`;
}

/** 返回使用正斜杠且无冗余分隔的相对路径。 */
export function normalizeWorkspacePath(relPath: string): string {
  let raw = String(relPath ?? '').trim().replace(/\\/g, '/');
  const rooted = raw.startsWith('/');
  raw = raw.replace(/\/{2,}/g, '/');
  const normalized = raw
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
  return rooted ? `/${normalized}` : normalized;
}

const hiddenPathReason = (p: string, real?: string): string =>
  `点开头的路径(如 .git、.gitignore)由系统管理,不能写入、移动或删除:${p}${real ? `(实际位置 ${real})` : ''}`;

/**
 * 写入工作区前的路径准入，所有角色和写入口共用：返回拒绝理由，null 表示可写。
 * 先按字符串拒绝 '..' 段和点开头的段（.git、.gitattributes、.gitignore 等），反斜杠视同正斜杠。
 * 再按真实路径判断：取最近一个已存在的自身或上级，经 realpathSync.native 展开（8.3 短名、符号链接、
 * junction），接上尚不存在的各段；越出工作区或含点开头的段同样拒绝。
 * 真实路径与给定路径必须一致。
 */
export function writeBlockReason(root: string, relPath: string): string | null {
  const p = normalizeWorkspacePath(relPath);
  const segments = p.split('/');
  if (segments.includes('..')) return `路径不能包含"..":${p}`;
  if (segments.some((segment) => segment.startsWith('.'))) return hiddenPathReason(p);
  let existing = resolve(root, p);
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const parent = dirname(existing);
      if (parent === existing) break;
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
  let rel: string;
  try {
    rel = relative(realpathSync.native(root), realpathSync.native(existing));
  } catch {
    return `路径无法解析:${p}`;
  }
  const real = [...rel.split(sep).filter(Boolean), ...missing];
  if (isAbsolute(rel) || real.includes('..')) return `路径解析后越出了工作区:${p}`;
  if (real.some((segment) => segment.startsWith('.'))) return hiddenPathReason(p, real.join('/'));
  // 盘上真实名字（8.3 短名、链接、大小写、流后缀）与给定路径不一致时拒绝，各层权限判断看到的就是实际改动的文件。
  if (real.join('/') !== p) return `路径与盘上的真实名字不一致，请改用：${real.join('/')}`;
  return null;
}

/**
 * 规范化后检查路径是否位于工作区内，允许区内的 a/../b。
 * resolveSafe 另拒绝所有 '..' 段；调用方按接口的路径约束选用。
 */
function insideWorkspace(root: string, rel: string): string {
  const abs = resolve(root, pathNormalize(rel));
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error(`path escapes workspace: ${rel}`);
  return abs;
}

/**
 * glob → 正则。支持 `**`(跨目录)、`*`、`?`、`{a,b}`;路径用 `/` 分隔,匹配整条工作区相对路径。
 * 花括号里的备选项按字面处理,不再展开通配符。
 */
export function globToRegExp(glob: string): RegExp {
  const escape = (s: string): string => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const close = glob.indexOf('}', i);
      if (close < 0) {
        re += '\\{';
        continue;
      }
      re += `(?:${glob.slice(i + 1, close).split(',').map(escape).join('|')})`;
      i = close;
    } else re += escape(c);
  }
  return new RegExp(`^${re}$`);
}

/** 字节数的短写:B、KB(一位小数)、MB(一位小数)。 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 文件清单行尾的「(大小, 最后修改日期)」;日期按本机时区。 */
function fileFacts(size: number, mtimeMs: number): string {
  return `(${formatSize(size)}, ${nowIso(SYSTEM_TIMEZONE, new Date(mtimeMs)).slice(0, 10)})`;
}

/** 条目不存在:列目录之后被删,或链接的目标不存在。 */
function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/** 条目不存在时返回 null,其余错误照常抛出。 */
function statIfPresent(abs: string): Stats | null {
  try {
    return statSync(abs);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

/** The cursor is an exclusive basename. Newer names can arrive between reads. */
export const LIST_PAGE_CAP = 48;
export const LIST_PAGE_CHARS = 6_000;

function listingNames(abs: string): string[] {
  return readdirSync(abs).filter(visibleEntry).sort();
}

/** A nested preview fits on one page or folds into its direct directory. */
function previewEntry(abs: string, rel: string, budget: { left: number }): string | null | undefined {
  try {
    return previewExisting(abs, rel, budget);
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}

function previewExisting(abs: string, rel: string, budget: { left: number }): string | null | undefined {
  if (--budget.left < 0) return null;
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) return statIfPresent(abs) ? `- ${rel} (link)` : undefined;
  if (!st.isDirectory()) return `- ${rel} ${fileFacts(st.size, st.mtimeMs)}`;
  const names = listingNames(abs);
  if (!names.length) return `- ${rel}/ (empty)`;
  const rows: string[] = [];
  for (const name of names.slice(0, LIST_DIR_CAP)) {
    const child = previewEntry(join(abs, name), `${rel}/${name}`, budget);
    if (child === null) return null;
    if (child !== undefined) rows.push(child);
  }
  if (names.length > LIST_DIR_CAP) {
    rows.push(`- ${rel}/ … 共 ${names.length} 项，以上只列了前 ${LIST_DIR_CAP} 项。list_files 指定 dir 为 ${rel} 可分页查看`);
  }
  return rows.join('\n');
}

function walkFilesAbs(dir: string, prefix: string, out: string[] = []): string[] {
  const entries = readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    // Dirents avoid a synchronous stat per file on large workspaces.
    const st = entry.isSymbolicLink() ? statIfPresent(abs) : entry;
    if (!st) continue;
    if (!st.isDirectory()) { out.push(rel); continue; }
    try {
      walkFilesAbs(abs, rel, out);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
  }
  return out;
}

/** 目录项排序:目录在前,同类按名。树与 listDir 共用这一条。 */
function dirsFirst(a: { name: string; isDirectory(): boolean }, b: { name: string; isDirectory(): boolean }): number {
  return Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name);
}

/** 隐藏文件与原子写的临时文件不进目录视图(与 git 忽略的口径一致)。 */
function visibleEntry(name: string): boolean {
  return !name.startsWith('.') && !name.includes('.tmp-');
}

/**
 * 工作区的二进制附件。mem: 句柄携带工作区相对路径，字节保存在部署的工作区中。
 * put 的路径不含目录时使用 dir（默认 blobs/）；get 可读取工作区内任意文件。
 * insideWorkspace 拒绝越出工作区的路径。
 */
export class WorkspaceBlobStore implements BlobStore {
  constructor(private readonly root: string, private readonly dir: string = BLOBS_DIR) {}

  /** put 实际写入的工作区相对路径，不含目录时补上 dir；不可写时抛错。 */
  resolvePath(nameHint: string): string {
    let rel = normalizeWorkspacePath(nameHint);
    if (!rel.includes('/')) rel = `${this.dir}${rel}`;
    const blocked = writeBlockReason(this.root, rel);
    if (blocked) throw new WorkspaceError(blocked);
    return rel;
  }

  put(nameHint: string, bytes: Uint8Array, mime: string): string {
    const rel = this.resolvePath(nameHint);
    const abs = insideWorkspace(this.root, rel);
    if (existsSync(abs) && statSync(abs).isDirectory()) throw new Error(`${rel} 是目录`);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
    void mime;
    return memHandle(relative(this.root, abs));
  }

  get(handle: string): { bytes: Uint8Array; mime: string } | null {
    const rel = handle.startsWith(MEM_SCHEME) ? handle.slice(MEM_SCHEME.length) : handle;
    if (!rel) return null;
    let abs: string;
    try {
      abs = insideWorkspace(this.root, rel);
    } catch {
      return null;
    }
    if (!existsSync(abs) || statSync(abs).isDirectory()) return null;
    return { bytes: readFileSync(abs), mime: mimeOfHandle(rel) };
  }

  list(prefix: string = this.dir): Array<{ handle: string; mime: string; size: number }> {
    let root: string;
    try {
      root = insideWorkspace(this.root, prefix || '.');
    } catch {
      return [];
    }
    if (!existsSync(root) || !statSync(root).isDirectory()) return [];
    const out: Array<{ handle: string; mime: string; size: number }> = [];
    const walk = (dir: string): void => {
      const entries = readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
          continue;
        }
        const st = statSync(abs);
        if (st.isDirectory()) walk(abs);
        else {
          const rel = relative(this.root, abs);
          out.push({ handle: memHandle(rel), mime: mimeOfHandle(rel), size: st.size });
        }
      }
    };
    walk(root);
    return out;
  }
}

export interface GitWorkspaceMemoryOptions {
  /** 工作区目录 = 记忆。不存在则创建。 */
  memoryDir: string;
  /** 不带目录的名字提示落进哪个工作区子目录。不给 = `blobs/`。 */
  blobsDir?: string;
  /** 版本历史出声的去处(建仓/提交失败);不给 = console.warn。 */
  warn?: (msg: string, data?: unknown) => void;
}

/** 检索命中的一份文件:整份行表 + 命中行号(上下文/计数/只列文件都在这之上拼)。 */
export interface GrepFileHit {
  path: string;
  lines: string[];
  hits: number[];
}

interface GrepOptions {
  match: (line: string) => boolean;
  path?: string;
  filter?: RegExp | null;
}

function searchable(path: string, opts: GrepOptions): boolean {
  return !path.includes('.tmp-') && (!opts.filter || opts.filter.test(path));
}

function matchFile(path: string, buf: Buffer, opts: GrepOptions): GrepFileHit | null {
  const text = decodeText(buf);
  if (text.includes('\0')) return null;
  const lines = text.split(/\r?\n/);
  const hits: number[] = [];
  lines.forEach((line, i) => { if (opts.match(line)) hits.push(i); });
  return hits.length ? { path, lines, hits } : null;
}

/** 保留 walkFilesAbs 的名字顺序。只跟随工作区内的链接，跳过祖先环。 */
async function* grepPaths(
  root: string, abs: string, rel: string, ancestors: Set<string>, signal?: AbortSignal,
): AsyncGenerator<{ path: string; file: string }> {
  signal?.throwIfAborted();
  if (ancestors.has(abs)) return;
  ancestors.add(abs);
  try {
    const entries = await readdir(abs, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.name.startsWith('.')) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      let file = join(abs, entry.name);
      let info: Pick<typeof entry, 'isDirectory' | 'isFile'> = entry;
      if (entry.isSymbolicLink()) {
        try {
          file = await realpath(file);
          if (file !== root && !file.startsWith(root + sep)) continue;
          info = await stat(file);
        } catch { continue; }
      }
      if (info.isDirectory()) yield* grepPaths(root, file, path, ancestors, signal);
      else if (info.isFile()) yield { path, file };
    }
  } finally {
    ancestors.delete(abs);
  }
}

export class GitWorkspaceMemory {
  /** 工作区根目录 = 记忆 */
  readonly memoryDir: string;
  /** 记忆里的二进制工件:工作区 blobs/ 下的文件,`mem:` 句柄即相对路径 */
  readonly blobs: WorkspaceBlobStore;
  /** 这份记忆的版本历史 */
  readonly git: WorkspaceGit;

  constructor(opts: GitWorkspaceMemoryOptions) {
    this.memoryDir = resolve(opts.memoryDir);
    if (!existsSync(this.memoryDir)) mkdirSync(this.memoryDir, { recursive: true });
    this.blobs = new WorkspaceBlobStore(this.memoryDir, opts.blobsDir);
    this.git = new WorkspaceGit(this.memoryDir, opts.warn);
  }

  // -------------------------------------------------------------------------
  // 首次初始化
  // -------------------------------------------------------------------------

  /** 仅创建尚不存在的种子文件；文件名和内容由调用方提供。 */
  seed(files: ReadonlyArray<readonly [string, string]>): void {
    for (const [rel, body] of files) {
      const abs = this.resolveSafe(rel);
      if (existsSync(abs)) continue;
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body, 'utf8');
    }
  }

  /** 建目录骨架。哪几个目录同样是人格约定,由调用方给。 */
  ensureDirs(dirs: readonly string[]): void {
    for (const d of dirs) {
      mkdirSync(join(this.memoryDir, ...d.split('/').filter(Boolean)), { recursive: true });
    }
  }

  // -------------------------------------------------------------------------
  // 路径安全
  // -------------------------------------------------------------------------

  normalize(relPath: string): string {
    return normalizeWorkspacePath(relPath);
  }

  /** 相对路径转绝对路径，拒绝盘符、绝对路径和任何 .. 段。 */
  resolveSafe(relPath: string): string {
    const s = this.normalize(relPath);
    if (/^[a-zA-Z]:/.test(s) || s.startsWith('/') || isAbsolute(s)) {
      throw new WorkspaceError(`只接受工作区内的相对路径,不接受绝对路径:${s}`);
    }
    if (s.split('/').some((seg) => seg === '..')) {
      throw new WorkspaceError(`路径不能包含"..",不允许离开工作区:${s}`);
    }
    const abs = resolve(this.memoryDir, s);
    const rel = relative(this.memoryDir, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new WorkspaceError(`路径解析后越出了工作区:${s}`);
    }
    return abs;
  }

  /** 写、追加、移动和删除用的路径：先过 writeBlockReason，再按 resolveSafe 解析。 */
  private resolveWritable(relPath: string): string {
    const blocked = writeBlockReason(this.memoryDir, relPath);
    if (blocked) throw new WorkspaceError(blocked);
    return this.resolveSafe(relPath);
  }

  /** 工具层那条较松的护栏(见 `insideWorkspace` 的注释);逃逸抛普通 Error。 */
  insideWorkspace(relPath: string): string {
    return insideWorkspace(this.memoryDir, relPath);
  }

  exists(relPath: string): boolean {
    try {
      return existsSync(this.resolveSafe(relPath));
    } catch {
      return false;
    }
  }

  isDir(relPath: string): boolean {
    try {
      const abs = this.resolveSafe(relPath);
      return existsSync(abs) && statSync(abs).isDirectory();
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // 读写
  // -------------------------------------------------------------------------

  readFile(relPath: string): string {
    const abs = this.resolveSafe(relPath);
    if (!existsSync(abs)) throw new WorkspaceError(`文件不存在:${this.normalize(relPath)}`);
    if (statSync(abs).isDirectory()) {
      throw new WorkspaceError(`${this.normalize(relPath)} 是目录,用 list_dir 查看它`);
    }
    return readTextFile(abs);
  }

  /** 同目录临时文件写完后 rename；失败时移除临时文件并保留原始错误。 */
  writeFileAtomic(relPath: string, content: string): void {
    const abs = this.resolveWritable(relPath);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      throw new WorkspaceError(`${this.normalize(relPath)} 是目录,不能作为文件写入`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${Math.random().toString(36).slice(2, 8)}`;
    try {
      writeFileSync(tmp, content, 'utf8');
      retryBusy(() => renameSync(tmp, abs));
    } catch (error) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // 保留原始写入错误。
      }
      throw error;
    }
  }

  /** 追加内容前保证现有文件以换行结尾。UTF-16 LE 的文件整份改写成 UTF-8 再接上。 */
  appendFile(relPath: string, content: string): void {
    const abs = this.resolveWritable(relPath);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      throw new WorkspaceError(`${this.normalize(relPath)} 是目录,不能追加`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    let payload = content;
    if (existsSync(abs)) {
      const bytes = readFileSync(abs);
      const prev = decodeText(bytes);
      if (prev.length > 0 && !prev.endsWith('\n')) payload = '\n' + payload;
      if (isUtf16Le(bytes)) {
        this.writeFileAtomic(relPath, prev + payload);
        return;
      }
    }
    appendFileSync(abs, payload, 'utf8');
  }

  renameFile(fromRel: string, toRel: string): void {
    const from = this.resolveWritable(fromRel);
    const to = this.resolveWritable(toRel);
    if (!existsSync(from)) throw new WorkspaceError(`文件不存在:${this.normalize(fromRel)}`);
    if (statSync(from).isDirectory()) {
      throw new WorkspaceError(`${this.normalize(fromRel)} 是目录,只能移动文件`);
    }
    if (existsSync(to)) {
      throw new WorkspaceError(`目标已存在:${this.normalize(toRel)},换个名字或先删除它`);
    }
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  }

  deleteFile(relPath: string): void {
    const abs = this.resolveWritable(relPath);
    if (!existsSync(abs)) throw new WorkspaceError(`文件不存在:${this.normalize(relPath)}`);
    if (statSync(abs).isDirectory()) {
      throw new WorkspaceError(`${this.normalize(relPath)} 是目录,只能删除文件`);
    }
    unlinkSync(abs);
  }

  /** 从 `relPath` 所在目录往上删空目录,到工作区根为止(根不删)。 */
  pruneEmptyDirs(relPath: string): void {
    let dir = dirname(this.resolveSafe(relPath));
    while (dir !== this.memoryDir && dir.startsWith(this.memoryDir + sep)) {
      if (!existsSync(dir) || readdirSync(dir).length > 0) return;
      rmdirSync(dir);
      dir = dirname(dir);
    }
  }

  // -------------------------------------------------------------------------
  // 遍历
  // -------------------------------------------------------------------------

  /** 列出一层目录，目录名带尾部 / 并排在文件前；路径无效时抛错。 */
  listDir(relPath = ''): string[] {
    const abs = this.resolveSafe(relPath);
    if (!existsSync(abs)) throw new WorkspaceError(`目录不存在:${this.normalize(relPath) || '工作区根'}`);
    if (!statSync(abs).isDirectory()) {
      throw new WorkspaceError(`${this.normalize(relPath)} 是文件,用 read_file 读它`);
    }
    return readdirSync(abs, { withFileTypes: true })
      .filter((e) => visibleEntry(e.name))
      .sort(dirsFirst)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  }

  /** `rel` 之下每一个文件的工作区相对路径(含 `rel` 前缀);点开头的整条跳过。 */
  walkFiles(rel = ''): string[] {
    const abs = this.insideWorkspace(rel || '.');
    const prefix = relative(this.memoryDir, abs).split(sep).filter(Boolean).join('/');
    return walkFilesAbs(abs, prefix);
  }

  /** 按文件名从末页往前翻，页内保持升序。before 只参与比较，不解析为路径。 */
  listing(dir = '', before?: string): string {
    const abs = this.insideWorkspace(dir || '.');
    if (!existsSync(abs)) return `[not found] ${dir}`;
    if (!statSync(abs).isDirectory()) return `[not a directory] ${dir}`;
    const rel = relative(this.memoryDir, abs).split(sep).filter(Boolean).join('/');
    const actual = relative(realpathSync.native(this.memoryDir), realpathSync.native(abs));
    if (isAbsolute(actual) || actual.split(sep).includes('..')) throw new Error('Directory outside workspace');
    const names = listingNames(abs);
    if (!names.length) return rel ? `${rel}/ is empty.` : 'Your workspace is empty.';
    const cut = before === undefined ? -1 : names.findIndex((name) => name >= before);
    const end = cut < 0 ? names.length : cut;
    if (!end) return 'No earlier entries.';
    const header = `Files in ${rel ? `${rel}/` : 'your workspace'}:\n`;
    const earlier = (i: number) => i ? `\n… ${i} earlier. list_files ${JSON.stringify({ dir: rel, before: names[i] })}` : '';
    const rows: string[] = [];
    let used = header.length;
    let start = end;
    while (start > 0 && rows.length < LIST_PAGE_CAP) {
      const name = names[start - 1];
      const path = rel ? `${rel}/${name}` : name;
      const preview = previewEntry(join(abs, name), path, { left: LIST_PAGE_CAP });
      if (preview === undefined) { start--; continue; }
      const suffixSize = earlier(start - 1).length;
      const row = preview === null || (preview.includes('\n') && header.length + preview.length + suffixSize > LIST_PAGE_CHARS)
        ? `- ${path}/ … list_files ${JSON.stringify({ dir: path })}`
        : preview;
      if (used + row.length + suffixSize > LIST_PAGE_CHARS) {
        if (!rows.length) return '[list failed] Path too long for a page.';
        break;
      }
      rows.push(row);
      used += row.length + 1;
      start--;
    }
    return header + rows.reverse().join('\n') + earlier(start);
  }

  /** 整棵树的树枝图。 */
  tree(): string {
    const lines: string[] = ['persona/'];
    const walk = (abs: string, prefix: string): void => {
      const entries = readdirSync(abs, { withFileTypes: true })
        .filter((e) => visibleEntry(e.name))
        .sort(dirsFirst);
      entries.forEach((e, i) => {
        const last = i === entries.length - 1;
        lines.push(prefix + (last ? '└── ' : '├── ') + e.name + (e.isDirectory() ? '/' : ''));
        if (e.isDirectory()) walk(join(abs, e.name), prefix + (last ? '    ' : '│   '));
      });
    };
    walk(this.memoryDir, '');
    return lines.join('\n');
  }

  /** MEMORY 0 仅渲染最外层直接子项,防止大型子目录占用常驻前缀。 */
  treeShallow(): string {
    const lines: string[] = ['persona/'];
    for (const e of readdirSync(this.memoryDir, { withFileTypes: true })
      .filter((entry) => visibleEntry(entry.name))
      .sort(dirsFirst)) {
      lines.push(e.isDirectory() ? `${e.name}/` : e.name);
    }
    return lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // 检索
  // -------------------------------------------------------------------------

  /**
   * 按名找文件的底层:模式匹配整条工作区相对路径,最近改过的在前。
   * 不以 `**` + `/` 开头的模式补上它,所以 `*.md` 找的是整棵树。
   */
  globFiles(pattern: string, dir = ''): string[] {
    const re = globToRegExp(pattern.startsWith('**/') ? pattern : `**/${pattern}`);
    return this.walkFiles(dir)
      .filter((f) => re.test(f))
      .flatMap((f) => {
        const st = statIfPresent(join(this.memoryDir, f));
        return st ? [{ f, mtime: st.mtimeMs }] : [];
      })
      .sort((a, b) => b.mtime - a.mtime)
      .map((x) => x.f);
  }

  /** 一份文件清单行尾的「(大小, 最后修改日期)」。 */
  facts(relPath: string): string {
    const st = statSync(join(this.memoryDir, relPath));
    return fileFacts(st.size, st.mtimeMs);
  }

  /**
 * 从 path（文件或目录，空值为工作区）检索，返回命中文件的行表和命中行号。
 * 跳过含 NUL 的二进制文件及原子写临时文件；按 CRLF/LF 切行。
 */
  grep(opts: GrepOptions): GrepFileHit[] {
    const where = opts.path ?? '';
    const abs = this.insideWorkspace(where || '.');
    const files = statSync(abs).isDirectory()
      ? this.walkFiles(where)
      : [relative(this.memoryDir, abs).split(sep).join('/')];
    const out: GrepFileHit[] = [];
    for (const f of files) {
      if (!searchable(f, opts)) continue;
      let buf: Buffer;
      try { buf = readFileSync(join(this.memoryDir, f)); }
      catch { continue; }
      const hit = matchFile(f, buf, opts);
      if (hit) out.push(hit);
    }
    return out;
  }

  /** 让每批磁盘读取都交回事件循环，依次产出命中的文件。 */
  async *grepAsync(opts: GrepOptions, signal?: AbortSignal): AsyncGenerator<GrepFileHit> {
    signal?.throwIfAborted();
    const target = this.insideWorkspace(opts.path || '.');
    const rel = relative(this.memoryDir, target).split(sep).join('/');
    const root = await realpath(this.memoryDir);
    const abs = await realpath(target);
    if (abs !== root && !abs.startsWith(root + sep)) throw new WorkspaceError('path escapes workspace');
    const info = await stat(abs);
    const files = info.isDirectory()
      ? grepPaths(root, abs, rel, new Set(), signal)
      : info.isFile() ? [{ path: rel, file: abs }] : [];
    const batch: Array<{ path: string; file: string }> = [];
    async function* scan() {
      // 同一批按目录顺序交付，保证 head_limit 和上下文不随读盘完成顺序变化。
      const buffers = await Promise.all(batch.map(({ file }) =>
        readFile(file, { signal }).catch(() => null),
      ));
      for (const [i, buf] of buffers.entries()) {
        signal?.throwIfAborted();
        if (!buf) continue;
        const hit = matchFile(batch[i].path, buf, opts);
        if (hit) yield hit;
      }
      batch.length = 0;
    }
    for await (const entry of files) {
      signal?.throwIfAborted();
      if (!searchable(entry.path, opts)) continue;
      batch.push(entry);
      if (batch.length === 4) yield* scan();
    }
    if (batch.length) yield* scan();
  }
}
