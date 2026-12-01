/**
 * Pure Markdown utilities shared by GRAPHITI ASTRA Web Console and Vitest unit tests:
 * - `computeLineDiff`: LCS line-level diff with large-document degradation metadata
 * - `toAsciiSkillSlug` / `parseSkillMarkdown`: YAML frontmatter + fallback Markdown parser aligned with backend ASCII slug rules
 * - `splitMarkdownChunks`: fence-aware Markdown chunker for ~340-char Workers Free ingestion
 */

export interface DiffLine {
  type: 'same' | 'add' | 'del';
  text: string;
}

export interface LineDiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  identical: boolean;
  degraded: boolean;
}

export interface ParsedSkillMarkdown {
  slug: string;
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  content: string;
  warnings: string[];
}

export const SKILL_DOMAIN_KEYWORDS: Array<{ tag: string; keywords: string[] }> = [
  { tag: '故障排查', keywords: ['debug', 'troubleshoot', 'fix', 'bug', 'error', 'pitfall', '排查', '排障', '修复', '报错', '故障'] },
  { tag: '步骤记录', keywords: ['workflow', 'steps', 'playbook', 'guide', 'deploy', 'checklist', '流程', '步骤', '手册', '部署', '运维'] },
  { tag: '程序架构', keywords: ['architecture', 'design', 'adr', 'pattern', 'refactor', 'system', '架构', '重构', '模块', '协议'] },
  { tag: '后台设计', keywords: ['backend', 'api', 'sql', 'mysql', 'worker', 'server', 'auth', 'database', '后端', '后台', '接口', '数据库'] },
  { tag: '前端设计', keywords: ['frontend', 'react', 'vue', 'css', 'html', 'vite', 'typescript', 'web', '前端', '组件', '样式'] },
  { tag: 'UI布局', keywords: ['layout', 'ui', 'ux', 'design system', 'responsive', 'a11y', '布局', '排版', '界面', '交互', '设计稿'] },
  { tag: '二次元设计', keywords: ['anime', 'kawaii', 'acg', 'cel', 'moe', '二次元', '萌系', '立绘', '沙勒'] },
  { tag: '3D模型', keywords: ['3d', 'mesh', 'rig', 'weight', 'shader', 'pbr', 'vrm', 'fbx', 'glb', '建模', '模型', '材质', '蒙皮'] },
  { tag: 'Blender', keywords: ['blender', 'bpy', 'eevee', 'cycles'] },
  { tag: 'Unity', keywords: ['unity', 'urp', 'hdrp', 'csharp', 'c#', 'prefab', 'vrchat', 'liltoon'] },
  { tag: '逆向工程', keywords: ['reverse', 'decompile', 'frida', 'ida', 'ghidra', 'hook', 'wasm', 'disasm', '逆向', '反编译', '抓包'] },
];

export function normalizeNewlines(input: string): string {
  return input.replace(/\r\n?/g, '\n');
}

/**
 * Compute LCS line-level diff between `oldText` and `newText`.
 * Degrades cleanly to linear comparison when `m * n > 120_000` to keep main thread responsive.
 */
export function computeLineDiff(oldText: string, newText: string): LineDiffResult {
  const normOld = normalizeNewlines(oldText);
  const normNew = normalizeNewlines(newText);
  if (normOld === normNew) {
    const lines: DiffLine[] = normOld
      ? normOld.split('\n').map((text) => ({ type: 'same', text }))
      : [];
    return { lines, added: 0, removed: 0, identical: true, degraded: false };
  }

  const a = normOld ? normOld.split('\n') : [];
  const b = normNew ? normNew.split('\n') : [];
  const m = a.length;
  const n = b.length;

  if (m * n > 120_000) {
    const lines: DiffLine[] = [];
    let added = 0;
    let removed = 0;
    const maxLen = Math.max(m, n);
    for (let i = 0; i < maxLen; i++) {
      const av = a[i];
      const bv = b[i];
      if (av === bv && av !== undefined) {
        lines.push({ type: 'same', text: av });
      } else {
        if (av !== undefined) {
          lines.push({ type: 'del', text: av });
          removed++;
        }
        if (bv !== undefined) {
          lines.push({ type: 'add', text: bv });
          added++;
        }
      }
    }
    return { lines, added, removed, identical: false, degraded: true };
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ type: 'same', text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({ type: 'del', text: a[i]! });
      removed++;
      i++;
    } else {
      lines.push({ type: 'add', text: b[j]! });
      added++;
      j++;
    }
  }
  while (i < m) {
    lines.push({ type: 'del', text: a[i]! });
    removed++;
    i++;
  }
  while (j < n) {
    lines.push({ type: 'add', text: b[j]! });
    added++;
    j++;
  }

  return { lines, added, removed, identical: false, degraded: false };
}

/**
 * Deterministic 64-bit FNV-1a fallback matching backend `src/core/learning.ts:hashSlugFallback`.
 */
function hashSlugFallback(input: string): string {
  const bytes = new TextEncoder().encode(input.trim().toLowerCase());
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]!);
    h = (h * prime) & mask;
  }
  return `u-${h.toString(16).padStart(16, '0')}`;
}

/**
 * Normalize raw text into an ASCII kebab-case slug 100% aligned with backend `normalizeSkillSlug`.
 */
export function toAsciiSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 128);
  return cleaned || hashSlugFallback(raw);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n');
  }
  return trimmed;
}

function parseYamlInlineList(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((s) => unquoteYamlScalar(s))
      .filter(Boolean);
  }
  return trimmed
    .split(/[,，]/)
    .map((s) => unquoteYamlScalar(s))
    .filter(Boolean);
}

function matchesKeyword(lowerText: string, keyword: string): boolean {
  if (/^[a-z0-9#+\s-]+$/i.test(keyword)) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(lowerText);
  }
  return lowerText.includes(keyword);
}

/**
 * Suggest matching 11-domain Chinese tags from skill title/description/body.
 */
export function suggestDomainTags(text: string): string[] {
  const lower = text.toLowerCase();
  const matched: string[] = [];
  for (const { tag, keywords } of SKILL_DOMAIN_KEYWORDS) {
    if (keywords.some((kw) => matchesKeyword(lower, kw))) {
      matched.push(tag);
    }
  }
  return matched.slice(0, 4);
}

/**
 * Extract the first H1 heading and first plain-text paragraph while skipping fenced code blocks.
 */
function extractFallbackHeadingAndDescription(body: string): { heading: string; paragraph: string } {
  const lines = body.split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let heading = '';
  const paragraphLines: string[] = [];
  let inParagraph = false;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as '`' | '~';
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
        if (inParagraph) break;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const trimmed = line.trim();
    if (!heading) {
      const h1 = trimmed.match(/^#\s+(.+)$/);
      if (h1 && h1[1]) {
        heading = h1[1].trim();
        continue;
      }
    }
    if (!trimmed) {
      if (inParagraph) break;
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed) || /^[-*+]\s+/.test(trimmed) || /^>\s*/.test(trimmed)) {
      if (inParagraph) break;
      continue;
    }
    inParagraph = true;
    paragraphLines.push(trimmed);
  }

  return {
    heading,
    paragraph: paragraphLines.join(' ').slice(0, 260),
  };
}

/**
 * Parse a `SKILL.md` file (with optional YAML frontmatter) into prefill fields.
 */
export function parseSkillMarkdown(rawText: string, fallbackFilename?: string): ParsedSkillMarkdown {
  const warnings: string[] = [];
  const normalized = normalizeNewlines(rawText).replace(/^\uFEFF/, '');
  const trimmedLeading = normalized.trimStart();

  let frontmatterText = '';
  let body = normalized.trim();

  const fmMatch = trimmedLeading.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n([\s\S]*)|\s*$)/);
  if (fmMatch) {
    frontmatterText = fmMatch[1] ?? '';
    body = (fmMatch[2] ?? '').trim();
  }

  const meta: Record<string, string | string[]> = {};
  if (frontmatterText) {
    const lines = frontmatterText.split('\n');
    let idx = 0;
    while (idx < lines.length) {
      const line = lines[idx]!;
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        idx++;
        continue;
      }
      const key = kv[1]!.toLowerCase();
      const rest = (kv[2] ?? '').trim();

      if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
        const fold = rest.startsWith('>');
        const blockLines: string[] = [];
        idx++;
        while (idx < lines.length && (/^\s+/.test(lines[idx]!) || lines[idx]!.trim() === '')) {
          blockLines.push(lines[idx]!.replace(/^\s{1,2}/, ''));
          idx++;
        }
        meta[key] = (fold ? blockLines.join(' ') : blockLines.join('\n')).trim();
        continue;
      }

      if (rest === '') {
        const items: string[] = [];
        let j = idx + 1;
        while (j < lines.length) {
          const nextLine = lines[j]!;
          const itemMatch = nextLine.match(/^\s*-\s+(.+)$/);
          if (itemMatch) {
            items.push(unquoteYamlScalar(itemMatch[1]!));
            j++;
          } else if (nextLine.trim() === '') {
            j++;
          } else {
            break;
          }
        }
        if (items.length > 0) {
          meta[key] = items;
          idx = j;
          continue;
        }
        meta[key] = '';
        idx++;
        continue;
      }

      if (rest.startsWith('[') && rest.endsWith(']')) {
        meta[key] = parseYamlInlineList(rest);
      } else {
        meta[key] = unquoteYamlScalar(rest);
      }
      idx++;
    }
  }

  const getScalar = (...keys: string[]): string => {
    for (const k of keys) {
      const v = meta[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && v.length > 0) return v.join(', ');
    }
    return '';
  };

  const getList = (...keys: string[]): string[] => {
    for (const k of keys) {
      const v = meta[k];
      if (Array.isArray(v)) return v.map((s) => s.trim()).filter(Boolean);
      if (typeof v === 'string' && v.trim()) return parseYamlInlineList(v);
    }
    return [];
  };

  const fallbackInfo = extractFallbackHeadingAndDescription(body);
  const fileBase = fallbackFilename
    ? fallbackFilename.replace(/^.*\//, '').replace(/\.(md|markdown|txt)$/i, '')
    : '';
  const usableFileBase = fileBase && !/^skill$/i.test(fileBase) ? fileBase : '';

  const name = (getScalar('name', 'title') || fallbackInfo.heading || usableFileBase || 'Imported Skill').slice(
    0,
    191,
  );
  const rawSlug = getScalar('slug', 'id') || usableFileBase || name;
  const slug = toAsciiSkillSlug(rawSlug);
  const description = (
    getScalar('description', 'summary', 'desc') ||
    fallbackInfo.paragraph ||
    name
  ).slice(0, 500);
  const triggers = getList('triggers', 'trigger', 'keywords', 'aliases');
  const explicitTags = getList('tags', 'tag', 'categories', 'domains');
  const tags =
    explicitTags.length > 0
      ? Array.from(new Set(explicitTags))
      : suggestDomainTags(`${name} ${description} ${body.slice(0, 1500)}`);

  if (!body) {
    body = normalized.trim();
    warnings.push('正文为空，已自动回退填充完整原文');
  }
  if (!frontmatterText) {
    warnings.push('未检测到标准 YAML Frontmatter，已从正文标题与首段自动推断元信息');
  }

  return {
    slug,
    name,
    description,
    triggers,
    tags,
    content: body,
    warnings,
  };
}

/**
 * Fence-aware Markdown splitter targeting ~340-char chunks (ideal for Workers Free 10ms CPU).
 * Never splits inside ``` or ~~~ fenced code blocks or across decimal/version numbers like `v1.2.3`.
 */
export function splitMarkdownChunks(text: string, targetChars = 340): string[] {
  const normalized = normalizeNewlines(text).trim();
  if (!normalized) return [];
  const safeTarget = Math.max(80, Math.floor(targetChars || 340));
  if (normalized.length <= safeTarget + 40) return [normalized];

  // Step 1: Parse into atomic blocks (headings, fenced code blocks, plain paragraphs)
  const lines = normalized.split('\n');
  const blocks: Array<{ text: string; isCode: boolean; isHeading: boolean }> = [];
  let buf: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const flushPlain = () => {
    const joined = buf.join('\n').trim();
    if (joined) {
      blocks.push({ text: joined, isCode: false, isHeading: /^#{1,6}\s+/.test(joined) });
    }
    buf = [];
  };

  for (const line of lines) {
    const fenceOpen = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceOpen) {
      const marker = fenceOpen[1]!;
      const ch = marker[0] as '`' | '~';
      if (!fenceChar) {
        flushPlain();
        fenceChar = ch;
        fenceLen = marker.length;
        buf = [line];
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        buf.push(line);
        blocks.push({ text: buf.join('\n'), isCode: true, isHeading: false });
        buf = [];
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }

    if (fenceChar) {
      buf.push(line);
      continue;
    }

    if (/^#{1,6}\s+/.test(line.trim())) {
      flushPlain();
      blocks.push({ text: line.trim(), isCode: false, isHeading: true });
      continue;
    }

    if (line.trim() === '') {
      flushPlain();
      continue;
    }

    buf.push(line);
  }

  if (buf.length > 0) {
    blocks.push({
      text: buf.join('\n').trim(),
      isCode: Boolean(fenceChar),
      isHeading: !fenceChar && /^#{1,6}\s+/.test(buf[0]!.trim()),
    });
  }

  // Step 2: Pack blocks into target-sized chunks without breaking code fences
  const chunks: string[] = [];
  let current = '';

  const flushCurrent = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  const splitOversizedPlain = (blockText: string, headingPrefix = '') => {
    let pendingPrefix = headingPrefix;
    const emitPiece = (piece: string) => {
      const trimmed = piece.trim();
      if (!trimmed) return;
      if (pendingPrefix) {
        chunks.push(`${pendingPrefix}${trimmed}`);
        pendingPrefix = '';
      } else {
        chunks.push(trimmed);
      }
    };
    const effectiveLimit = () =>
      pendingPrefix ? Math.max(60, safeTarget + 40 - pendingPrefix.length) : safeTarget + 40;
    const effectiveSliceStep = () =>
      pendingPrefix ? Math.max(40, safeTarget - pendingPrefix.length) : safeTarget;

    // Split ONLY the body text on CJK sentence ends or ASCII `.!?` followed by whitespace (never breaking headings or v1.2.3)
    const sentences = blockText
      .split(/(?<=[。！？；;])|(?<=[.!?])(?=\s|$)/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (sentences.length <= 1) {
      let cursor = 0;
      while (cursor < blockText.length) {
        const step = effectiveSliceStep();
        const slice = blockText.slice(cursor, cursor + step).trim();
        cursor += step;
        if (slice) emitPiece(slice);
      }
      if (pendingPrefix) {
        chunks.push(pendingPrefix.trim());
        pendingPrefix = '';
      }
      return;
    }

    let acc = '';
    for (const sentence of sentences) {
      const maxLen = effectiveLimit();
      if (sentence.length > maxLen) {
        if (acc.trim()) {
          emitPiece(acc);
          acc = '';
        }
        let cursor = 0;
        while (cursor < sentence.length) {
          const step = effectiveSliceStep();
          const slice = sentence.slice(cursor, cursor + step).trim();
          cursor += step;
          if (slice) emitPiece(slice);
        }
        continue;
      }
      const sep = acc ? (/[\u4e00-\u9fa5。！？；]$/.test(acc) ? '' : ' ') : '';
      const candidate = acc ? `${acc}${sep}${sentence}` : sentence;
      if (candidate.length <= maxLen) {
        acc = candidate;
      } else {
        if (acc.trim()) emitPiece(acc);
        acc = sentence;
      }
    }
    if (acc.trim()) emitPiece(acc);
    if (pendingPrefix) {
      chunks.push(pendingPrefix.trim());
      pendingPrefix = '';
    }
  };

  for (const block of blocks) {
    if (block.isHeading && current.trim()) {
      flushCurrent();
    }

    if (block.isCode) {
      // Keep fenced code blocks intact whenever possible
      const candidate = current ? `${current}\n\n${block.text}` : block.text;
      if (candidate.length <= safeTarget + 60) {
        current = candidate;
      } else {
        flushCurrent();
        chunks.push(block.text);
      }
      continue;
    }

    if (block.text.length > safeTarget + 40) {
      // Keep a preceding standalone heading attached to the first piece without feeding heading punctuation to sentence splitter
      const headingPrefix =
        current && /^#{1,6}\s+/.test(current) && !current.includes('\n') ? `${current}\n\n` : '';
      if (headingPrefix) {
        current = '';
        splitOversizedPlain(block.text, headingPrefix);
      } else {
        flushCurrent();
        splitOversizedPlain(block.text);
      }
      continue;
    }

    const candidate = current ? `${current}\n\n${block.text}` : block.text;
    if (candidate.length <= safeTarget + 40) {
      current = candidate;
    } else {
      flushCurrent();
      current = block.text;
    }
  }

  flushCurrent();
  return chunks;
}
