import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Download,
  Edit3,
  Eye,
  File as FileIcon,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSync,
  Image as ImageIcon,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  api,
  type R2FileDTO,
  type R2FilePartitionSummaryDTO,
} from '../api';
import { getGroupColor } from './GraphCanvas';

interface FilesViewProps {
  groups: string[];
  activeGroup: string;
  selectedGroup: string;
  defaultGroupId: string;
  r2Bound: boolean;
  onSelectGroup: (group: string) => void;
  onNotify: (kind: 'ok' | 'error', text: string, payload?: unknown) => void;
}

type CategoryFilter = 'all' | 'image' | 'doc' | 'code' | 'other';

interface LocalFileEntry {
  path: string;
  file: File;
  sha256: string;
  size: number;
  mtimeMs: number;
}

interface SyncPlan {
  folderName: string;
  mode: 'handle' | 'upload';
  added: LocalFileEntry[];
  modified: LocalFileEntry[];
  unchanged: LocalFileEntry[];
  cloudOnly: R2FileDTO[];
  skipped: Array<{ path: string; reason: string }>;
}

interface FileSystemHandleLike {
  kind: 'file' | 'directory';
  name: string;
}

interface FileSystemFileHandleLike extends FileSystemHandleLike {
  kind: 'file';
  getFile(): Promise<File>;
  createWritable(): Promise<{
    write(data: Blob | ArrayBuffer | Uint8Array): Promise<void>;
    close(): Promise<void>;
  }>;
}

interface FileSystemDirectoryHandleLike extends FileSystemHandleLike {
  kind: 'directory';
  entries(): AsyncIterable<[string, FileSystemHandleLike]>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FileSystemDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandleLike>;
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const IGNORED_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'ico']);
const DOC_EXTS = new Set(['pdf', 'md', 'markdown', 'mdx', 'txt', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'tsv']);
const CODE_EXTS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'jsonc', 'jsonl', 'html', 'htm', 'css',
  'xml', 'yaml', 'yml', 'toml', 'sql', 'py', 'go', 'rs', 'java', 'kt', 'cs', 'cpp', 'c', 'h',
  'sh', 'bash', 'ps1', 'ini', 'cfg', 'conf', 'log', 'svg',
]);
const SAFE_TEXT_PREVIEW_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
]);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function fileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx < 0 || idx === name.length - 1) return '';
  return name.slice(idx + 1).toLowerCase();
}

function classifyFile(file: R2FileDTO): Exclude<CategoryFilter, 'all'> {
  const ext = fileExtension(file.name);
  if (IMAGE_EXTS.has(ext) || file.content_type.startsWith('image/')) return 'image';
  if (DOC_EXTS.has(ext) || file.content_type === 'application/pdf') return 'doc';
  if (CODE_EXTS.has(ext) || file.content_type === 'application/json') return 'code';
  return 'other';
}

function isValidClientGroupId(raw: string): boolean {
  const t = raw.trim();
  if (!t || t.length > 128 || t === '__all__' || t === '.' || t === '..') return false;
  if (/[\u0000-\u001f\u007f]/.test(t)) return false;
  return !/[\\/?#%]/.test(t) && !t.includes('..');
}

function normalizeClientRelPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .split('/')
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}

function shouldIgnoreLocalPath(relPath: string): boolean {
  const parts = relPath.split('/');
  for (const seg of parts) {
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower === 'node_modules') return true;
  }
  const last = parts[parts.length - 1]?.toLowerCase() ?? '';
  return IGNORED_FILE_NAMES.has(last);
}

async function computeSha256Hex(file: File | Blob): Promise<string> {
  const buf = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

async function collectFilesFromDirectoryHandle(
  root: FileSystemDirectoryHandleLike,
  onProgress?: (scanned: number, name: string) => void,
): Promise<{ entries: Array<{ path: string; file: File }>; skipped: Array<{ path: string; reason: string }> }> {
  const entries: Array<{ path: string; file: File }> = [];
  const skipped: Array<{ path: string; reason: string }> = [];

  const walk = async (handle: FileSystemDirectoryHandleLike, prefix: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    for await (const [name, child] of handle.entries()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (shouldIgnoreLocalPath(rel)) continue;
      if (child.kind === 'directory') {
        await walk(child as FileSystemDirectoryHandleLike, rel, depth + 1);
      } else if (child.kind === 'file') {
        const file = await (child as FileSystemFileHandleLike).getFile();
        if (file.size > MAX_UPLOAD_BYTES) {
          skipped.push({ path: rel, reason: `超过 50 MiB（${formatBytes(file.size)}）` });
          continue;
        }
        entries.push({ path: rel, file });
        onProgress?.(entries.length, rel);
      }
    }
  };

  await walk(root, '', 0);
  return { entries, skipped };
}

interface WebkitEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (success: (f: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (success: (entries: WebkitEntryLike[]) => void, error?: (err: unknown) => void) => void;
  };
}

async function collectDroppedItems(
  dataTransfer: DataTransfer,
): Promise<Array<{ relPath: string; file: File }>> {
  const out: Array<{ relPath: string; file: File }> = [];

  const readEntry = async (entry: WebkitEntryLike, prefix: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    if (entry.isFile && entry.file) {
      const file = await new Promise<File>((resolve, reject) => {
        entry.file!(resolve, reject);
      });
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!shouldIgnoreLocalPath(relPath)) {
        out.push({ relPath, file });
      }
    } else if (entry.isDirectory && entry.createReader) {
      const reader = entry.createReader();
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      while (true) {
        const batch = await new Promise<WebkitEntryLike[]>((resolve, reject) => {
          reader.readEntries(resolve, reject);
        });
        if (!batch.length) break;
        for (const child of batch) {
          await readEntry(child, nextPrefix, depth + 1);
        }
      }
    }
  };

  const items = Array.from(dataTransfer.items ?? []);
  const entries = items
    .map((item) => {
      const fn = (item as unknown as { webkitGetAsEntry?: () => WebkitEntryLike | null }).webkitGetAsEntry;
      return typeof fn === 'function' ? fn.call(item) : null;
    })
    .filter((e): e is WebkitEntryLike => Boolean(e));

  if (entries.length > 0) {
    for (const entry of entries) {
      await readEntry(entry, '', 0);
    }
    return out;
  }

  for (const file of Array.from(dataTransfer.files ?? [])) {
    if (!shouldIgnoreLocalPath(file.name)) {
      out.push({ relPath: file.name, file });
    }
  }
  return out;
}

function renderFileIcon(file: R2FileDTO) {
  const cat = classifyFile(file);
  if (cat === 'image') return <ImageIcon size={16} style={{ color: 'var(--azure)', flexShrink: 0 }} aria-hidden="true" />;
  if (cat === 'doc') return <FileText size={16} style={{ color: 'var(--mint)', flexShrink: 0 }} aria-hidden="true" />;
  if (cat === 'code') return <FileCode2 size={16} style={{ color: '#7c3aed', flexShrink: 0 }} aria-hidden="true" />;
  return <FileIcon size={16} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} aria-hidden="true" />;
}

export const FilesView: React.FC<FilesViewProps> = ({
  groups,
  activeGroup,
  selectedGroup,
  defaultGroupId,
  r2Bound,
  onSelectGroup,
  onNotify,
}) => {
  const idPrefix = useId();
  const [targetGroup, setTargetGroup] = useState<string>(() =>
    selectedGroup !== '__all__' ? selectedGroup : activeGroup || defaultGroupId || 'main',
  );
  const [customPartitions, setCustomPartitions] = useState<string[]>([]);
  const [newPartitionName, setNewPartitionName] = useState('');

  const [r2BoundState, setR2BoundState] = useState(r2Bound);
  const [partitions, setPartitions] = useState<R2FilePartitionSummaryDTO[]>([]);
  const [files, setFiles] = useState<R2FileDTO[]>([]);
  const [totalBytes, setTotalBytes] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);

  const [currentFolder, setCurrentFolder] = useState('');
  const [virtualFolders, setVirtualFolders] = useState<string[]>([]);
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [viewMode, setViewMode] = useState<'folder' | 'flat'>('folder');
  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');

  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);

  const [editingFile, setEditingFile] = useState<R2FileDTO | null>(null);
  const [moveTargetPath, setMoveTargetPath] = useState('');

  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progressText, setProgressText] = useState<string | null>(null);
  const [progressValue, setProgressValue] = useState(0);
  const [progressMax, setProgressMax] = useState(1);

  // Sync panel state
  const [dirHandle, setDirHandle] = useState<FileSystemDirectoryHandleLike | null>(null);
  const [localFolderFiles, setLocalFolderFiles] = useState<Array<{ path: string; file: File }> | null>(null);
  const [localFolderName, setLocalFolderName] = useState('');
  const [syncPlan, setSyncPlan] = useState<SyncPlan | null>(null);
  const [syncMirrorDelete, setSyncMirrorDelete] = useState(false);
  const [confirmMirrorDelete, setConfirmMirrorDelete] = useState(false);
  const [pullOverwriteModified, setPullOverwriteModified] = useState(false);

  // Preview dialog state
  const previewDialogRef = useRef<HTMLDialogElement | null>(null);
  const [previewFile, setPreviewFile] = useState<R2FileDTO | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewKind, setPreviewKind] = useState<'image' | 'pdf' | 'audio' | 'video' | 'text' | 'download'>('download');
  const previewUrlRef = useRef<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const supportsDirectoryPicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';

  useEffect(() => {
    setR2BoundState(r2Bound);
  }, [r2Bound]);

  // Sync targetGroup when global sidebar switches to a specific partition
  useEffect(() => {
    if (selectedGroup && selectedGroup !== '__all__' && selectedGroup !== targetGroup) {
      setTargetGroup(selectedGroup);
    }
  }, [selectedGroup]); // eslint-disable-line react-hooks/exhaustive-deps

  // Safari fallback for <dialog closedby="any"> light dismiss
  useEffect(() => {
    const dialog = previewDialogRef.current;
    if (!dialog) return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      if (dialog.open) pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (dialog.open && pressedOutside && isOutside(e)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  const revokePreviewUrl = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewUrl(null);
  }, []);

  useEffect(() => {
    return () => {
      revokePreviewUrl();
    };
  }, [revokePreviewUrl]);

  const loadPartitions = useCallback(async () => {
    try {
      const res = await api.listFilePartitions();
      setR2BoundState(res.r2_bound);
      setPartitions(res.partitions ?? []);
    } catch (err) {
      onNotify('error', `读取分区文件统计失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [onNotify]);

  const loadFiles = useCallback(
    async (groupId: string) => {
      setLoading(true);
      try {
        const res = await api.listFiles(groupId, { all: true });
        setR2BoundState(res.r2_bound);
        setFiles(res.files ?? []);
        setTotalBytes(res.total_bytes ?? 0);
        setTruncated(Boolean(res.truncated));
      } catch (err) {
        onNotify('error', `读取分区「${groupId}」文件失败：${err instanceof Error ? err.message : String(err)}`);
        setFiles([]);
        setTotalBytes(0);
        setTruncated(false);
      } finally {
        setLoading(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    void loadPartitions();
  }, [loadPartitions]);

  useEffect(() => {
    setCurrentFolder('');
    setVirtualFolders([]);
    setSelectedPaths(new Set());
    setConfirmDeletePath(null);
    setConfirmBatchDelete(false);
    setEditingFile(null);
    setSyncPlan(null);
    setConfirmMirrorDelete(false);
    void loadFiles(targetGroup);
  }, [targetGroup, loadFiles]);

  const partitionMap = useMemo(() => {
    const map = new Map<string, R2FilePartitionSummaryDTO>();
    for (const p of partitions) map.set(p.group_id, p);
    return map;
  }, [partitions]);

  const mergedGroups = useMemo(() => {
    const set = new Set<string>([
      defaultGroupId || 'main',
      ...groups,
      ...partitions.map((p) => p.group_id),
      ...customPartitions,
      targetGroup,
    ]);
    return Array.from(set)
      .filter((g) => g && g !== '__all__')
      .sort((a, b) => {
        if (a === 'main') return -1;
        if (b === 'main') return 1;
        return a.localeCompare(b);
      });
  }, [defaultGroupId, groups, partitions, customPartitions, targetGroup]);

  const handleChoosePartition = (g: string) => {
    setTargetGroup(g);
    onSelectGroup(g);
  };

  const handleAddPartition = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newPartitionName.trim();
    if (!isValidClientGroupId(cleaned)) {
      onNotify('error', '分区名仅允许 1–128 字符，禁止 / \\ .. ? # % 与控制字符，且不能为 __all__');
      return;
    }
    if (!customPartitions.includes(cleaned)) {
      setCustomPartitions((prev) => [...prev, cleaned]);
    }
    setNewPartitionName('');
    handleChoosePartition(cleaned);
  };

  const handleRefresh = async () => {
    await Promise.all([loadPartitions(), loadFiles(targetGroup)]);
  };

  const uploadBatch = async (
    items: Array<{ relPath: string; file: File }>,
    source: 'upload' | 'sync',
    baseFolder: string,
  ) => {
    if (items.length === 0) return;
    setBusy(true);
    setProgressMax(items.length);
    setProgressValue(0);
    let okCount = 0;
    const errors: string[] = [];
    try {
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (item.file.size > MAX_UPLOAD_BYTES) {
          errors.push(`${item.relPath}: 超过 50 MiB 上限`);
          setProgressValue(i + 1);
          continue;
        }
        const combined = normalizeClientRelPath(
          baseFolder ? `${baseFolder}/${item.relPath}` : item.relPath,
        );
        if (!combined) {
          setProgressValue(i + 1);
          continue;
        }
        setProgressText(`正在上传 (${i + 1}/${items.length})：${combined}`);
        try {
          const sha256 = await computeSha256Hex(item.file);
          await api.uploadFile(targetGroup, combined, item.file, {
            sha256,
            mtimeMs: item.file.lastModified || undefined,
            source,
          });
          okCount += 1;
        } catch (err) {
          errors.push(`${combined}: ${err instanceof Error ? err.message : String(err)}`);
        }
        setProgressValue(i + 1);
      }
      if (okCount > 0) {
        onNotify(
          errors.length > 0 ? 'error' : 'ok',
          errors.length > 0
            ? `已上传 ${okCount} 个文件，失败 ${errors.length} 个（${errors[0]}）`
            : `已上传 ${okCount} 个文件到分区「${targetGroup}」`,
        );
      } else if (errors.length > 0) {
        onNotify('error', `上传失败：${errors[0]}`);
      }
      await handleRefresh();
    } finally {
      setBusy(false);
      setProgressText(null);
      setProgressValue(0);
    }
  };

  const handleFileInputChange = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const items = Array.from(fileList)
      .filter((f) => !shouldIgnoreLocalPath(f.name))
      .map((f) => ({ relPath: f.name, file: f }));
    if (fileInputRef.current) fileInputRef.current.value = '';
    await uploadBatch(items, 'upload', currentFolder);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (busy || !r2BoundState) return;
    try {
      const dropped = await collectDroppedItems(e.dataTransfer);
      if (dropped.length === 0) return;
      await uploadBatch(dropped, 'upload', currentFolder);
    } catch (err) {
      onNotify('error', `解析拖拽文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const buildSyncPlan = useCallback(
    async (
      folderName: string,
      mode: 'handle' | 'upload',
      rawEntries: Array<{ path: string; file: File }>,
      skipped: Array<{ path: string; reason: string }>,
    ) => {
      setBusy(true);
      setProgressMax(Math.max(1, rawEntries.length));
      setProgressValue(0);
      setProgressText(`正在扫描并计算本地 SHA-256（0/${rawEntries.length}）...`);
      try {
        const cloudRes = await api.listFiles(targetGroup, { all: true });
        setFiles(cloudRes.files ?? []);
        setTotalBytes(cloudRes.total_bytes ?? 0);
        setTruncated(Boolean(cloudRes.truncated));
        const cloudMap = new Map<string, R2FileDTO>();
        for (const cf of cloudRes.files ?? []) {
          cloudMap.set(cf.path, cf);
        }

        const localEntries: LocalFileEntry[] = [];
        for (let i = 0; i < rawEntries.length; i++) {
          const entry = rawEntries[i]!;
          const normalizedPath = normalizeClientRelPath(entry.path);
          if (!normalizedPath) {
            setProgressValue(i + 1);
            continue;
          }
          setProgressText(`正在计算摘要 (${i + 1}/${rawEntries.length})：${normalizedPath}`);
          const sha256 = await computeSha256Hex(entry.file);
          localEntries.push({
            path: normalizedPath,
            file: entry.file,
            sha256,
            size: entry.file.size,
            mtimeMs: entry.file.lastModified || Date.now(),
          });
          setProgressValue(i + 1);
        }

        const added: LocalFileEntry[] = [];
        const modified: LocalFileEntry[] = [];
        const unchanged: LocalFileEntry[] = [];
        const localSet = new Set<string>();

        for (const le of localEntries) {
          localSet.add(le.path);
          const remote = cloudMap.get(le.path);
          if (!remote) {
            added.push(le);
          } else if (remote.sha256 && remote.sha256 === le.sha256) {
            unchanged.push(le);
          } else if (!remote.sha256 && remote.size_bytes === le.size) {
            unchanged.push(le);
          } else {
            modified.push(le);
          }
        }

        const cloudOnly = (cloudRes.files ?? []).filter((cf) => !localSet.has(cf.path));
        setSyncPlan({
          folderName,
          mode,
          added,
          modified,
          unchanged,
          cloudOnly,
          skipped,
        });
        setConfirmMirrorDelete(false);
        onNotify(
          'ok',
          `目录比对完成：新增 ${added.length}、变更 ${modified.length}、未变 ${unchanged.length}、仅云端 ${cloudOnly.length}`,
        );
      } catch (err) {
        onNotify('error', `扫描比对失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusy(false);
        setProgressText(null);
        setProgressValue(0);
      }
    },
    [targetGroup, onNotify],
  );

  const handleOpenDirectoryPicker = async () => {
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandleLike>;
        }
      ).showDirectoryPicker;
      const handle = await picker({ mode: 'readwrite' });
      setDirHandle(handle);
      setLocalFolderFiles(null);
      setLocalFolderName(handle.name);
      const { entries, skipped } = await collectFilesFromDirectoryHandle(handle, (count, name) => {
        setProgressText(`已扫描 ${count} 个文件：${name}`);
      });
      await buildSyncPlan(handle.name, 'handle', entries, skipped);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      onNotify('error', `打开本地目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleFolderUploadChange = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const rawArr = Array.from(fileList);
    if (folderInputRef.current) folderInputRef.current.value = '';
    const firstRel = (rawArr[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const rootName = firstRel.includes('/') ? firstRel.split('/')[0]! : '本地文件夹';
    const entries: Array<{ path: string; file: File }> = [];
    const skipped: Array<{ path: string; reason: string }> = [];

    for (const f of rawArr) {
      const fullRel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      const stripped = fullRel.includes('/') ? fullRel.slice(fullRel.indexOf('/') + 1) : fullRel;
      if (shouldIgnoreLocalPath(stripped)) continue;
      if (f.size > MAX_UPLOAD_BYTES) {
        skipped.push({ path: stripped, reason: `超过 50 MiB（${formatBytes(f.size)}）` });
        continue;
      }
      entries.push({ path: stripped, file: f });
    }
    setDirHandle(null);
    setLocalFolderName(rootName);
    setLocalFolderFiles(entries);
    await buildSyncPlan(rootName, 'upload', entries, skipped);
  };

  const handleRescanSync = async () => {
    if (dirHandle) {
      const { entries, skipped } = await collectFilesFromDirectoryHandle(dirHandle);
      await buildSyncPlan(dirHandle.name, 'handle', entries, skipped);
    } else if (localFolderFiles) {
      await buildSyncPlan(localFolderName || '本地文件夹', 'upload', localFolderFiles, []);
    }
  };

  const handleExecutePushSync = async (includeMirrorDelete: boolean) => {
    if (!syncPlan) return;
    const toUpload = [...syncPlan.added, ...syncPlan.modified];
    const toDelete = includeMirrorDelete ? syncPlan.cloudOnly.map((f) => f.path) : [];
    const totalSteps = toUpload.length + (toDelete.length > 0 ? Math.ceil(toDelete.length / 100) : 0);
    if (totalSteps === 0) {
      onNotify('ok', '本地与云端已完全一致，无需同步');
      return;
    }

    setBusy(true);
    setProgressMax(totalSteps);
    setProgressValue(0);
    let uploaded = 0;
    let deleted = 0;
    const errors: string[] = [];

    try {
      for (let i = 0; i < toUpload.length; i++) {
        const entry = toUpload[i]!;
        setProgressText(`增量推送 (${i + 1}/${toUpload.length})：${entry.path}`);
        try {
          await api.uploadFile(targetGroup, entry.path, entry.file, {
            sha256: entry.sha256,
            mtimeMs: entry.mtimeMs,
            source: 'sync',
          });
          uploaded += 1;
        } catch (err) {
          errors.push(`${entry.path}: ${err instanceof Error ? err.message : String(err)}`);
        }
        setProgressValue(i + 1);
      }

      if (toDelete.length > 0) {
        for (let offset = 0; offset < toDelete.length; offset += 100) {
          const chunk = toDelete.slice(offset, offset + 100);
          setProgressText(`镜像清理云端多余文件（${offset + chunk.length}/${toDelete.length}）...`);
          try {
            const res = await api.deleteFiles(targetGroup, chunk);
            deleted += res.count;
          } catch (err) {
            errors.push(`清理失败: ${err instanceof Error ? err.message : String(err)}`);
          }
          setProgressValue(toUpload.length + Math.floor(offset / 100) + 1);
        }
      }

      setConfirmMirrorDelete(false);
      await handleRefresh();
      if (dirHandle || localFolderFiles) {
        await handleRescanSync();
      }
      if (errors.length > 0) {
        onNotify('error', `同步完成：推送 ${uploaded}，清理 ${deleted}，失败 ${errors.length}（${errors[0]}）`);
      } else {
        onNotify(
          'ok',
          deleted > 0
            ? `镜像同步完成：已推送 ${uploaded} 个文件，清理 ${deleted} 个云端多余文件`
            : `增量推送完成：已同步 ${uploaded} 个文件到分区「${targetGroup}」`,
        );
      }
    } finally {
      setBusy(false);
      setProgressText(null);
      setProgressValue(0);
    }
  };

  const handleExecutePullSync = async () => {
    if (!dirHandle || !syncPlan) return;
    const targets: string[] = [
      ...syncPlan.cloudOnly.map((f) => f.path),
      ...(pullOverwriteModified ? syncPlan.modified.map((f) => f.path) : []),
    ];
    if (targets.length === 0) {
      onNotify('ok', '本地没有需要拉取的新文件');
      return;
    }

    setBusy(true);
    setProgressMax(targets.length);
    setProgressValue(0);
    let pulled = 0;
    const errors: string[] = [];

    try {
      for (let i = 0; i < targets.length; i++) {
        const relPath = targets[i]!;
        setProgressText(`拉取到本地 (${i + 1}/${targets.length})：${relPath}`);
        try {
          const { blob } = await api.fetchFileContent(targetGroup, relPath, true);
          const segments = relPath.split('/').filter(Boolean);
          const fileName = segments.pop()!;
          let dir = dirHandle;
          for (const seg of segments) {
            dir = await dir.getDirectoryHandle(seg, { create: true });
          }
          const fh = await dir.getFileHandle(fileName, { create: true });
          const writable = await fh.createWritable();
          await writable.write(blob);
          await writable.close();
          pulled += 1;
        } catch (err) {
          errors.push(`${relPath}: ${err instanceof Error ? err.message : String(err)}`);
        }
        setProgressValue(i + 1);
      }
      await handleRescanSync();
      onNotify(
        errors.length > 0 ? 'error' : 'ok',
        errors.length > 0
          ? `拉取完成：成功 ${pulled}，失败 ${errors.length}（${errors[0]}）`
          : `已从 R2 拉取 ${pulled} 个文件到本地目录「${dirHandle.name}」`,
      );
    } finally {
      setBusy(false);
      setProgressText(null);
      setProgressValue(0);
    }
  };

  const handlePreview = async (file: R2FileDTO) => {
    revokePreviewUrl();
    setPreviewFile(file);
    setPreviewText(null);
    setPreviewError(null);
    setPreviewLoading(true);
    const dialog = previewDialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();

    try {
      const mime = file.content_type.split(';')[0]!.trim().toLowerCase();
      if (mime.startsWith('image/') && mime !== 'image/svg+xml') {
        const { blob } = await api.fetchFileContent(targetGroup, file.path, false);
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setPreviewKind('image');
      } else if (mime === 'application/pdf') {
        const { blob } = await api.fetchFileContent(targetGroup, file.path, false);
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setPreviewKind('pdf');
      } else if (mime === 'audio/mpeg' || mime === 'audio/wav' || mime === 'audio/ogg') {
        const { blob } = await api.fetchFileContent(targetGroup, file.path, false);
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setPreviewKind('audio');
      } else if (mime === 'video/mp4' || mime === 'video/webm') {
        const { blob } = await api.fetchFileContent(targetGroup, file.path, false);
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreviewUrl(url);
        setPreviewKind('video');
      } else if (
        SAFE_TEXT_PREVIEW_MIMES.has(mime) ||
        classifyFile(file) === 'code' ||
        fileExtension(file.name) === 'md' ||
        fileExtension(file.name) === 'txt' ||
        fileExtension(file.name) === 'csv'
      ) {
        const { blob } = await api.fetchFileContent(targetGroup, file.path, false);
        const slice = blob.size > MAX_TEXT_PREVIEW_BYTES ? blob.slice(0, MAX_TEXT_PREVIEW_BYTES) : blob;
        const text = await slice.text();
        setPreviewText(
          blob.size > MAX_TEXT_PREVIEW_BYTES
            ? `${text}\n\n...（文件超过 512 KB，已截断预览，请点击下方下载完整文件）`
            : text,
        );
        setPreviewKind('text');
      } else {
        setPreviewKind('download');
      }
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleDownload = async (file: R2FileDTO) => {
    try {
      const { blob } = await api.fetchFileContent(targetGroup, file.path, true);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      onNotify('error', `下载失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleMoveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingFile) return;
    const cleaned = normalizeClientRelPath(moveTargetPath);
    if (!cleaned || cleaned === editingFile.path) {
      setEditingFile(null);
      return;
    }
    setBusy(true);
    try {
      await api.moveFile({
        group_id: targetGroup,
        from_path: editingFile.path,
        to_path: cleaned,
        overwrite: false,
      });
      onNotify('ok', `已移动为 ${cleaned}`);
      setEditingFile(null);
      await handleRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSingle = async (path: string) => {
    setBusy(true);
    try {
      await api.deleteFiles(targetGroup, [path]);
      setConfirmDeletePath(null);
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        next.delete(path);
        return next;
      });
      onNotify('ok', `已删除 ${path}`);
      await handleRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSelected = async () => {
    const paths = Array.from(selectedPaths);
    if (paths.length === 0) return;
    setBusy(true);
    try {
      let totalDeleted = 0;
      for (let i = 0; i < paths.length; i += 100) {
        const res = await api.deleteFiles(targetGroup, paths.slice(i, i + 100));
        totalDeleted += res.count;
      }
      setSelectedPaths(new Set());
      setConfirmBatchDelete(false);
      onNotify('ok', `已批量删除 ${totalDeleted} 个文件`);
      await handleRefresh();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const seg = newFolderName.trim().replace(/[\\/]+/g, '');
    if (!seg || seg === '.' || seg === '..') {
      onNotify('error', '请输入合法的子目录名');
      return;
    }
    const nextPath = currentFolder ? `${currentFolder}/${seg}` : seg;
    setVirtualFolders((prev) => (prev.includes(nextPath) ? prev : [...prev, nextPath]));
    setCurrentFolder(nextPath);
    setViewMode('folder');
    setNewFolderName('');
    setShowNewFolder(false);
    onNotify('ok', `已进入目录「${nextPath}」，上传文件后即自动落盘 R2`);
  };

  // Filtered files and immediate child subfolders
  const { visibleFolders, visibleFiles } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = files.filter((f) => {
      if (category !== 'all' && classifyFile(f) !== category) return false;
      if (q && !f.path.toLowerCase().includes(q) && !f.name.toLowerCase().includes(q)) return false;
      return true;
    });

    if (viewMode === 'flat' || q) {
      return { visibleFolders: [] as string[], visibleFiles: matched };
    }

    const folderSet = new Set<string>();
    const directFiles: R2FileDTO[] = [];
    const prefix = currentFolder ? `${currentFolder}/` : '';

    for (const f of matched) {
      if (prefix && !f.path.startsWith(prefix)) continue;
      const rest = prefix ? f.path.slice(prefix.length) : f.path;
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        folderSet.add(rest.slice(0, slashIdx));
      } else {
        directFiles.push(f);
      }
    }

    for (const vf of virtualFolders) {
      if (prefix && !vf.startsWith(prefix)) continue;
      const rest = prefix ? vf.slice(prefix.length) : vf;
      const seg = rest.split('/')[0];
      if (seg) folderSet.add(seg);
    }

    return {
      visibleFolders: Array.from(folderSet).sort((a, b) => a.localeCompare(b)),
      visibleFiles: directFiles,
    };
  }, [files, category, searchQuery, viewMode, currentFolder, virtualFolders]);

  const breadcrumbParts = currentFolder ? currentFolder.split('/').filter(Boolean) : [];
  const allVisibleSelected =
    visibleFiles.length > 0 && visibleFiles.every((f) => selectedPaths.has(f.path));

  const toggleSelectAllVisible = () => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const f of visibleFiles) next.delete(f.path);
      } else {
        for (const f of visibleFiles) next.add(f.path);
      }
      return next;
    });
  };

  const toggleSelectOne = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const currentSummary = partitionMap.get(targetGroup);

  return (
    <div className="schale-scroll">
      <section className="schale-page">
        <header className="schale-page-header">
          <div className="page-title-group">
            <span className="page-icon-box">
              <FolderOpen size={18} strokeWidth={2} />
            </span>
            <div>
              <h1 className="page-heading">分区文件管理</h1>
              <p className="page-sub">
                每个记忆分区拥有独立 R2 路径（<code className="mono">files/{targetGroup}/</code>），支持本地上传、安全预览与目录增量同步
              </p>
            </div>
          </div>
          <span className={`chip ${r2BoundState ? 'mint' : 'rose'}`}>
            {r2BoundState ? 'R2 · IMAGE_BUCKET 已连接' : '未挂载 R2 存储桶'}
          </span>
        </header>

        <div className="schale-page-body split-settings">
          {/* Left Partition Rail */}
          <aside className="settings-sidebar" aria-label="记忆分区文件库列表">
            <div className="settings-menu-list">
              {mergedGroups.map((g) => {
                const summary = partitionMap.get(g);
                const count = summary?.file_count ?? 0;
                const size = summary?.total_bytes ?? 0;
                const isActive = g === targetGroup;
                return (
                  <button
                    key={g}
                    type="button"
                    aria-current={isActive ? 'page' : undefined}
                    className={`settings-menu-item ${isActive ? 'active' : ''}`}
                    onClick={() => handleChoosePartition(g)}
                  >
                    <span className="settings-menu-ico">
                      <span
                        className="r2-partition-dot"
                        style={{ background: isActive ? '#ffffff' : getGroupColor(g) }}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="settings-menu-text">
                      <strong className="mono">{g}</strong>
                      <small>{count > 0 ? `${count} 文件 · ${formatBytes(size)}` : '空分区'}</small>
                    </span>
                    {count > 0 && <span className="settings-menu-badge">{count}</span>}
                  </button>
                );
              })}
            </div>

            <form className="r2-new-partition-form" onSubmit={handleAddPartition}>
              <label className="field-label" htmlFor={`${idPrefix}-new-part`}>
                新建分区文件库
              </label>
              <div className="input-row">
                <input
                  id={`${idPrefix}-new-part`}
                  className="input mono"
                  value={newPartitionName}
                  onChange={(e) => setNewPartitionName(e.target.value)}
                  placeholder="如 project-docs"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button
                  type="submit"
                  className="btn-ghost btn-sm"
                  aria-label="打开或创建分区文件库"
                  disabled={!newPartitionName.trim()}
                >
                  <Plus size={14} />
                </button>
              </div>
            </form>
          </aside>

          {/* Right Main Pane */}
          <div className="window-main-pane">
            {!r2BoundState && (
              <div className="feedback-box error" role="alert">
                <div>当前 Worker 未挂载 Cloudflare R2 存储桶绑定（<code>IMAGE_BUCKET</code>）。请在 <code>wrangler.jsonc</code> 中启用 <code>r2_buckets</code> 并开通 R2 后重新部署。</div>
              </div>
            )}

            {/* Upload & Directory Sync Card */}
            <div className="moe-subcard">
              <div className="moe-subcard-head">
                <div>
                  <div className="card-title">
                    分区 <code className="mono">{targetGroup}</code> · R2 文件库
                  </div>
                  <div className="card-sub">
                    当前共 <strong>{files.length}</strong> 个文件 · 合计 <strong>{formatBytes(totalBytes || currentSummary?.total_bytes || 0)}</strong>
                    {truncated ? '（已达单次列表上限 20,000）' : ''}
                    {' · '}单文件上限 50 MiB，鉴权私有读取（不公开暴露直链）
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={loading || busy}
                    onClick={() => void handleRefresh()}
                  >
                    <RefreshCw size={13} /> 刷新
                  </button>
                </div>
              </div>

              <div className="r2-file-actions-bar">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => void handleFileInputChange(e.target.files)}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  style={{ display: 'none' }}
                  {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                  onChange={(e) => void handleFolderUploadChange(e.target.files)}
                />

                <button
                  type="button"
                  className="btn-primary btn-sm"
                  disabled={busy || !r2BoundState}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} /> 上传文件
                </button>

                {supportsDirectoryPicker && (
                  <button
                    type="button"
                    className="btn-candy-sky btn-sm"
                    disabled={busy || !r2BoundState}
                    onClick={() => void handleOpenDirectoryPicker()}
                  >
                    <FolderSync size={13} /> 双向目录同步
                  </button>
                )}

                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  disabled={busy || !r2BoundState}
                  onClick={() => folderInputRef.current?.click()}
                >
                  <FolderOpen size={13} /> 文件夹上传同步
                </button>

                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  disabled={busy || !r2BoundState}
                  onClick={() => setShowNewFolder((v) => !v)}
                >
                  <FolderPlus size={13} /> 新建子目录
                </button>
              </div>

              {showNewFolder && (
                <form className="input-row" onSubmit={handleCreateFolder}>
                  <input
                    className="input mono"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder={`在 ${currentFolder || '根目录'} 下创建子目录名...`}
                    aria-label="子目录名称"
                  />
                  <button type="submit" className="btn-primary btn-sm" disabled={!newFolderName.trim()}>
                    创建并进入
                  </button>
                  <button type="button" className="btn-ghost btn-sm" onClick={() => setShowNewFolder(false)}>
                    取消
                  </button>
                </form>
              )}

              {/* Drag and Drop Zone */}
              <div
                className={`r2-file-dropzone ${dragging ? 'dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!dragging) setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => void handleDrop(e)}
              >
                <Upload size={16} aria-hidden="true" />
                <span>
                  拖拽文件或整个文件夹到此处，自动上传至{' '}
                  <code className="mono">
                    files/{targetGroup}/{currentFolder ? `${currentFolder}/` : ''}
                  </code>
                </span>
              </div>

              {progressText && (
                <div className="r2-file-progress">
                  <div className="r2-file-progress-text">{progressText}</div>
                  <progress value={progressValue} max={Math.max(1, progressMax)} />
                </div>
              )}

              {/* Local Directory Sync Diff Panel */}
              {syncPlan && (
                <div className="r2-file-sync-panel">
                  <div className="r2-file-sync-head">
                    <div>
                      <strong>
                        本地目录同步 · <code className="mono">{syncPlan.folderName}</code>
                      </strong>
                      <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                        {syncPlan.mode === 'handle'
                          ? '已获取读写句柄：支持增量推送到 R2 与从 R2 拉取回本地'
                          : '浏览器文件夹上传模式：支持 SHA-256 增量推送与可选镜像清理'}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => void handleRescanSync()}
                      >
                        <RefreshCw size={12} /> 重新扫描
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => {
                          setSyncPlan(null);
                          setDirHandle(null);
                          setLocalFolderFiles(null);
                          setConfirmMirrorDelete(false);
                        }}
                      >
                        <X size={12} /> 断开目录
                      </button>
                    </div>
                  </div>

                  <div className="r2-sync-chips">
                    <span className="chip mint">新增 {syncPlan.added.length}</span>
                    <span className="chip sky">变更 {syncPlan.modified.length}</span>
                    <span className="chip">未变（跳过）{syncPlan.unchanged.length}</span>
                    <span className="chip violet">仅云端 {syncPlan.cloudOnly.length}</span>
                    {syncPlan.skipped.length > 0 && (
                      <span className="chip rose">超限跳过 {syncPlan.skipped.length}</span>
                    )}
                  </div>

                  {(syncPlan.added.length > 0 || syncPlan.modified.length > 0 || syncPlan.cloudOnly.length > 0) && (
                    <div className="r2-sync-preview">
                      {syncPlan.added.slice(0, 10).map((f) => (
                        <div key={`a:${f.path}`} className="r2-sync-item add">
                          <span className="mono">+ {f.path}</span>
                          <span>{formatBytes(f.size)}</span>
                        </div>
                      ))}
                      {syncPlan.modified.slice(0, 10).map((f) => (
                        <div key={`m:${f.path}`} className="r2-sync-item mod">
                          <span className="mono">~ {f.path}</span>
                          <span>{formatBytes(f.size)}</span>
                        </div>
                      ))}
                      {syncPlan.cloudOnly.slice(0, 10).map((f) => (
                        <div key={`c:${f.path}`} className="r2-sync-item cloud">
                          <span className="mono">↓ {f.path}</span>
                          <span>{formatBytes(f.size_bytes)}</span>
                        </div>
                      ))}
                      {syncPlan.added.length + syncPlan.modified.length + syncPlan.cloudOnly.length > 30 && (
                        <div className="muted" style={{ fontSize: 11.5, paddingTop: 4 }}>
                          仅预览前 30 条差异项…
                        </div>
                      )}
                    </div>
                  )}

                  <div className="r2-sync-controls">
                    <label className="check-row" style={{ fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={syncMirrorDelete}
                        onChange={(e) => {
                          setSyncMirrorDelete(e.target.checked);
                          setConfirmMirrorDelete(false);
                        }}
                      />
                      镜像清理云端多余文件（删除仅云端 {syncPlan.cloudOnly.length} 项）
                    </label>

                    {syncPlan.mode === 'handle' && (
                      <label className="check-row" style={{ fontSize: 12 }}>
                        <input
                          type="checkbox"
                          checked={pullOverwriteModified}
                          onChange={(e) => setPullOverwriteModified(e.target.checked)}
                        />
                        拉取时同时覆盖本地已变更文件（{syncPlan.modified.length} 项）
                      </label>
                    )}

                    <div className="r2-sync-btns">
                      {syncPlan.mode === 'handle' && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={
                            busy ||
                            (syncPlan.cloudOnly.length === 0 &&
                              (!pullOverwriteModified || syncPlan.modified.length === 0))
                          }
                          onClick={() => void handleExecutePullSync()}
                        >
                          <Download size={12} /> 从 R2 拉取到本地
                        </button>
                      )}

                      {syncMirrorDelete && syncPlan.cloudOnly.length > 0 && confirmMirrorDelete ? (
                        <>
                          <button
                            type="button"
                            className="btn-danger btn-sm"
                            disabled={busy}
                            onClick={() => void handleExecutePushSync(true)}
                          >
                            确认同步并清理 {syncPlan.cloudOnly.length} 个云端文件
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => setConfirmMirrorDelete(false)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          disabled={
                            busy ||
                            (syncPlan.added.length === 0 &&
                              syncPlan.modified.length === 0 &&
                              !(syncMirrorDelete && syncPlan.cloudOnly.length > 0))
                          }
                          onClick={() => {
                            if (syncMirrorDelete && syncPlan.cloudOnly.length > 0) {
                              setConfirmMirrorDelete(true);
                              return;
                            }
                            void handleExecutePushSync(false);
                          }}
                        >
                          <FolderSync size={12} /> 增量推送到 R2
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* File Explorer Card */}
            <div className="moe-subcard">
              <div className="r2-file-toolbar">
                <nav className="r2-breadcrumb" aria-label="目录路径">
                  <button
                    type="button"
                    className={`btn-ghost btn-sm ${currentFolder === '' && viewMode === 'folder' ? 'active' : ''}`}
                    onClick={() => {
                      setCurrentFolder('');
                      setViewMode('folder');
                    }}
                  >
                    根目录
                  </button>
                  {breadcrumbParts.map((part, idx) => {
                    const targetPath = breadcrumbParts.slice(0, idx + 1).join('/');
                    return (
                      <React.Fragment key={targetPath}>
                        <ChevronRight size={13} className="muted" aria-hidden="true" />
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => {
                            setCurrentFolder(targetPath);
                            setViewMode('folder');
                          }}
                        >
                          {part}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </nav>

                <div className="r2-file-filters">
                  <div className="schale-inline-search" style={{ minWidth: 180 }}>
                    <Search size={13} className="muted" aria-hidden="true" />
                    <input
                      className="input-plain"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="搜索文件名或路径..."
                      aria-label="搜索分区文件"
                    />
                  </div>

                  <select
                    className="select"
                    style={{ width: 'auto', minWidth: 96 }}
                    aria-label="文件分类筛选"
                    value={category}
                    onChange={(e) => setCategory(e.target.value as CategoryFilter)}
                  >
                    <option value="all">全部分类</option>
                    <option value="image">图片</option>
                    <option value="doc">文档</option>
                    <option value="code">代码/配置</option>
                    <option value="other">其他</option>
                  </select>

                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => setViewMode((v) => (v === 'folder' ? 'flat' : 'folder'))}
                  >
                    {viewMode === 'folder' ? '平铺全部' : '目录视图'}
                  </button>
                </div>
              </div>

              {selectedPaths.size > 0 && (
                <div className="r2-batch-bar">
                  <span>已选中 <strong>{selectedPaths.size}</strong> 个文件</span>
                  {!confirmBatchDelete ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-danger btn-sm"
                        disabled={busy}
                        onClick={() => setConfirmBatchDelete(true)}
                      >
                        <Trash2 size={12} /> 批量删除
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => setSelectedPaths(new Set())}
                      >
                        取消选择
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-danger btn-sm"
                        disabled={busy}
                        onClick={() => void handleDeleteSelected()}
                      >
                        确认删除 {selectedPaths.size} 个文件
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => setConfirmBatchDelete(false)}
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>
              )}

              {loading ? (
                <div className="muted" style={{ padding: '20px 0', textAlign: 'center', fontSize: 13 }}>
                  正在加载分区「{targetGroup}」的文件列表...
                </div>
              ) : visibleFolders.length === 0 && visibleFiles.length === 0 ? (
                <div className="muted" style={{ padding: '28px 12px', textAlign: 'center', fontSize: 13 }}>
                  {searchQuery || category !== 'all'
                    ? '未找到匹配的文件，请调整搜索词或分类筛选。'
                    : `分区「${targetGroup}」当前目录下暂无文件。可直接拖拽或点击上方「上传文件 / 双向目录同步」。`}
                </div>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-label={`分区 ${targetGroup} 文件列表`}
                  className="r2-file-table-wrap"
                >
                  <table className="r2-file-table">
                    <thead>
                      <tr>
                        <th className="col-check">
                          <input
                            type="checkbox"
                            aria-label="全选当前列表文件"
                            checked={allVisibleSelected}
                            onChange={toggleSelectAllVisible}
                          />
                        </th>
                        <th>名称</th>
                        <th>大小</th>
                        <th>类型</th>
                        <th>更新时间</th>
                        <th>校验</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleFolders.map((folderName) => {
                        const nextPath = currentFolder ? `${currentFolder}/${folderName}` : folderName;
                        return (
                          <tr key={`dir:${nextPath}`}>
                            <td className="col-check" />
                            <th scope="row">
                              <button
                                type="button"
                                className="r2-file-name-btn"
                                onClick={() => setCurrentFolder(nextPath)}
                              >
                                <Folder size={16} style={{ color: 'var(--azure)', flexShrink: 0 }} aria-hidden="true" />
                                <span className="mono">{folderName}/</span>
                              </button>
                            </th>
                            <td>—</td>
                            <td>目录</td>
                            <td>—</td>
                            <td>—</td>
                            <td>
                              <button
                                type="button"
                                className="btn-ghost btn-sm"
                                onClick={() => setCurrentFolder(nextPath)}
                              >
                                打开
                              </button>
                            </td>
                          </tr>
                        );
                      })}

                      {visibleFiles.map((file) => {
                        const isEditing = editingFile?.path === file.path;
                        const label = viewMode === 'flat' || searchQuery ? file.path : file.name;
                        return (
                          <tr key={file.path}>
                            <td className="col-check">
                              <input
                                type="checkbox"
                                aria-label={`选择 ${file.path}`}
                                checked={selectedPaths.has(file.path)}
                                onChange={() => toggleSelectOne(file.path)}
                              />
                            </td>
                            <th scope="row">
                              {isEditing ? (
                                <form className="r2-inline-move-form" onSubmit={(e) => void handleMoveSubmit(e)}>
                                  <input
                                    className="input mono"
                                    value={moveTargetPath}
                                    onChange={(e) => setMoveTargetPath(e.target.value)}
                                    aria-label="新的文件路径"
                                    autoFocus
                                  />
                                  <button type="submit" className="btn-primary btn-sm" disabled={busy}>
                                    <Check size={12} />
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost btn-sm"
                                    onClick={() => setEditingFile(null)}
                                  >
                                    <X size={12} />
                                  </button>
                                </form>
                              ) : (
                                <button
                                  type="button"
                                  className="r2-file-name-btn"
                                  title={file.path}
                                  onClick={() => void handlePreview(file)}
                                >
                                  {renderFileIcon(file)}
                                  <span className="r2-file-name-text">{label}</span>
                                </button>
                              )}
                            </th>
                            <td className="mono">{formatBytes(file.size_bytes)}</td>
                            <td className="mono muted">{file.content_type}</td>
                            <td>{formatTime(file.uploaded_at)}</td>
                            <td className="mono muted">{file.sha256 ? file.sha256.slice(0, 8) : '—'}</td>
                            <td>
                              <div className="r2-row-actions">
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  title="预览"
                                  aria-label={`预览 ${file.name}`}
                                  onClick={() => void handlePreview(file)}
                                >
                                  <Eye size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  title="下载"
                                  aria-label={`下载 ${file.name}`}
                                  onClick={() => void handleDownload(file)}
                                >
                                  <Download size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  title="重命名或移动"
                                  aria-label={`移动 ${file.name}`}
                                  onClick={() => {
                                    setEditingFile(file);
                                    setMoveTargetPath(file.path);
                                  }}
                                >
                                  <Edit3 size={12} />
                                </button>
                                {confirmDeletePath !== file.path ? (
                                  <button
                                    type="button"
                                    className="btn-danger btn-sm"
                                    title="删除"
                                    aria-label={`删除 ${file.name}`}
                                    disabled={busy}
                                    onClick={() => setConfirmDeletePath(file.path)}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      className="btn-danger btn-sm"
                                      disabled={busy}
                                      onClick={() => void handleDeleteSingle(file.path)}
                                    >
                                      确认
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-ghost btn-sm"
                                      onClick={() => setConfirmDeletePath(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Native <dialog> Preview Modal (Modern Web Guidance compliant) */}
      <dialog
        ref={previewDialogRef}
        className="r2-preview-dialog"
        aria-labelledby={`${idPrefix}-preview-title`}
        {...({ closedby: 'any' } as Record<string, string>)}
        onClose={() => {
          revokePreviewUrl();
          setPreviewText(null);
          setPreviewError(null);
          if (previewDialogRef.current) previewDialogRef.current.returnValue = '';
        }}
      >
        <div className="r2-preview-head">
          <div style={{ minWidth: 0 }}>
            <h1 id={`${idPrefix}-preview-title`} className="r2-preview-title">
              {previewFile?.name ?? '文件预览'}
            </h1>
            {previewFile && (
              <div className="muted mono" style={{ fontSize: 11.5 }}>
                {previewFile.group_id}/{previewFile.path} · {formatBytes(previewFile.size_bytes)} · {previewFile.content_type}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            {previewFile && (
              <button
                type="button"
                className="btn-primary btn-sm"
                onClick={() => void handleDownload(previewFile)}
              >
                <Download size={13} /> 下载
              </button>
            )}
            <form method="dialog">
              <button type="submit" className="btn-ghost btn-sm" aria-label="关闭预览">
                <X size={14} />
              </button>
            </form>
          </div>
        </div>

        <div className="r2-preview-body">
          {previewLoading ? (
            <div className="muted" style={{ padding: 32, textAlign: 'center' }}>正在加载文件内容...</div>
          ) : previewError ? (
            <div className="feedback-box error" role="alert">{previewError}</div>
          ) : previewKind === 'image' && previewUrl ? (
            <img src={previewUrl} alt={previewFile?.name ?? '预览图片'} className="r2-preview-img" />
          ) : previewKind === 'pdf' && previewUrl ? (
            <iframe src={previewUrl} title={previewFile?.name ?? 'PDF 预览'} className="r2-preview-iframe" />
          ) : previewKind === 'audio' && previewUrl ? (
            <audio src={previewUrl} controls style={{ width: '100%' }} />
          ) : previewKind === 'video' && previewUrl ? (
            <video src={previewUrl} controls className="r2-preview-img" />
          ) : previewKind === 'text' && previewText !== null ? (
            <pre className="code-box r2-preview-pre">{previewText}</pre>
          ) : (
            <div style={{ padding: 28, textAlign: 'center', display: 'grid', gap: 12, justifyItems: 'center' }}>
              <div className="muted" style={{ fontSize: 13 }}>
                该文件类型（<code className="mono">{previewFile?.content_type}</code>）出于安全策略不支持浏览器内联渲染，请点击下载到本地查看。
              </div>
              {previewFile && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void handleDownload(previewFile)}
                >
                  <Download size={14} /> 安全下载 {previewFile.name}
                </button>
              )}
            </div>
          )}
        </div>
      </dialog>
    </div>
  );
};
