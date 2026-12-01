import { describe, expect, it } from 'vitest';
import { normalizeSkillSlug } from '../src/core/learning.js';
import {
  computeLineDiff,
  parseSkillMarkdown,
  splitMarkdownChunks,
  suggestDomainTags,
  toAsciiSkillSlug,
} from '../web/src/utils/markdown.js';

describe('Web Markdown Pure Utilities (SKILL.md Parser, Chunking, LCS Diff)', () => {
  it('aligns toAsciiSkillSlug 100% with backend normalizeSkillSlug for ASCII and pure-CJK inputs', () => {
    const samples = [
      'MySQL 5.7 Deployment Playbook',
      '  Hello__World!!  ',
      '二次元立绘设计规范',
      '故障排查/排障手册',
      '',
    ];
    for (const s of samples) {
      expect(toAsciiSkillSlug(s)).toBe(normalizeSkillSlug(s));
    }
    expect(toAsciiSkillSlug('二次元立绘设计规范')).toMatch(/^u-[0-9a-f]{16}$/);
  });

  it('parses YAML frontmatter including CRLF, leading blank lines, block scalars, and inline/block lists', () => {
    const md = [
      '',
      '  ',
      '---',
      'name: "Workers Free Debug Guide"',
      'slug: workers-debug',
      'description: >',
      '  Troubleshoot Cloudflare Workers CPU limit',
      '  and MySQL 5.7 query timeouts.',
      'triggers:',
      '  - cpu limit',
      '  - "worker timeout"',
      'tags: [后台设计, 故障排查]',
      '---',
      '',
      '# Steps',
      '1. Profile SQL queries.',
    ].join('\r\n');

    const parsed = parseSkillMarkdown(md, 'SKILL.md');
    expect(parsed.slug).toBe('workers-debug');
    expect(parsed.name).toBe('Workers Free Debug Guide');
    expect(parsed.description).toContain('Cloudflare Workers CPU limit');
    expect(parsed.description).toContain('MySQL 5.7 query timeouts.');
    expect(parsed.triggers).toEqual(['cpu limit', 'worker timeout']);
    expect(parsed.tags).toEqual(['后台设计', '故障排查']);
    expect(parsed.content).toBe('# Steps\n1. Profile SQL queries.');
    expect(parsed.warnings).toHaveLength(0);
  });

  it('falls back safely without frontmatter and ignores # comments inside fenced code blocks', () => {
    const md = [
      '```bash',
      '# This is a shell comment, not an H1 title',
      'echo hello',
      '```',
      '',
      '# Unity URP Shader Checklist',
      '',
      'Verify shader variants and mobile draw calls before release.',
      '',
      '## Details',
      '- Check lilToon outline settings.',
    ].join('\n');

    const parsedFromNamedFile = parseSkillMarkdown(md, 'unity-shader.md');
    expect(parsedFromNamedFile.name).toBe('Unity URP Shader Checklist');
    expect(parsedFromNamedFile.slug).toBe('unity-shader');
    expect(parsedFromNamedFile.description).toContain('Verify shader variants');
    expect(parsedFromNamedFile.tags).toContain('Unity');
    expect(parsedFromNamedFile.tags).toContain('3D模型');
    expect(parsedFromNamedFile.warnings.length).toBeGreaterThan(0);

    // Generic SKILL.md filename falls back to H1 heading for slug
    const parsedFromSkillMd = parseSkillMarkdown(md, 'SKILL.md');
    expect(parsedFromSkillMd.slug).toBe('unity-urp-shader-checklist');

    // Word-boundary check: words containing "ui" (like "guide" or "build") must NOT trigger UI布局
    expect(suggestDomainTags('Deployment build guide checklist')).not.toContain('UI布局');
    expect(suggestDomainTags('Blender bpy mesh shader')).toEqual(
      expect.arrayContaining(['3D模型', 'Blender']),
    );
  });

  it('splits long Markdown without breaking fenced code blocks (``` and ~~~) or version/decimal numbers', () => {
    const md = [
      '# Section One',
      'Release v1.2.3 improved latency by 3.14ms on edge workers. Keep numbers intact.',
      '',
      '```ts',
      '# Not a heading inside fence',
      'const a = 1;',
      '',
      'const b = 2;',
      '```',
      '',
      '~~~bash',
      '# Another comment inside tilde fence',
      'npm run build',
      '~~~',
      '',
      '## Section Two',
      'Second section explains fallback chunking for very long sentences without spaces or headings. '.repeat(
        6,
      ),
    ].join('\n');

    const chunks = splitMarkdownChunks(md, 220);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    // Every fenced block must remain balanced within a single chunk
    for (const chunk of chunks) {
      const backtickFences = chunk.match(/^```/gm)?.length ?? 0;
      const tildeFences = chunk.match(/^~~~/gm)?.length ?? 0;
      expect(backtickFences % 2).toBe(0);
      expect(tildeFences % 2).toBe(0);
    }
    // Version and decimal strings are not split across chunk boundaries
    expect(chunks.some((c) => c.includes('v1.2.3') && c.includes('3.14ms'))).toBe(true);

    // Punctuated headings followed by oversized paragraphs stay attached to chunk[0] with blank-line separation preserved
    const cjkFaq = `## 常见问题？\n${'这是一段非常长而且中间没有停顿的说明文字'.repeat(20)}`;
    const cjkChunks = splitMarkdownChunks(cjkFaq, 220);
    expect(cjkChunks.length).toBeGreaterThanOrEqual(2);
    expect(cjkChunks[0]?.startsWith('## 常见问题？\n\n这是一段非常长')).toBe(true);

    const enFaq = `## Why?\nShort first sentence. ${'Another short sentence. '.repeat(15)}`;
    const enChunks = splitMarkdownChunks(enFaq, 220);
    expect(enChunks.length).toBeGreaterThanOrEqual(2);
    expect(enChunks[0]?.startsWith('## Why?\n\nShort first sentence.')).toBe(true);
  });

  it('computes accurate LCS line diff, identical detection, and large-doc degradation', () => {
    const same = computeLineDiff('a\r\nb', 'a\nb');
    expect(same.identical).toBe(true);
    expect(same.added).toBe(0);
    expect(same.removed).toBe(0);
    expect(same.degraded).toBe(false);

    const diff = computeLineDiff('line1\nold\nline3', 'line1\nnewA\nnewB\nline3');
    expect(diff.identical).toBe(false);
    expect(diff.degraded).toBe(false);
    expect(diff.removed).toBe(1);
    expect(diff.added).toBe(2);
    expect(diff.lines.filter((l) => l.type === 'same').map((l) => l.text)).toEqual([
      'line1',
      'line3',
    ]);

    // Trigger >120,000 cell degradation guard
    const bigA = Array.from({ length: 400 }, (_, i) => `row-${i}`).join('\n');
    const bigB = Array.from({ length: 400 }, (_, i) => (i === 50 ? 'changed-50' : `row-${i}`)).join(
      '\n',
    );
    const degraded = computeLineDiff(bigA, bigB);
    expect(degraded.degraded).toBe(true);
    expect(degraded.added).toBe(1);
    expect(degraded.removed).toBe(1);
  });
});
