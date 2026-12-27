import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Database,
  Eye,
  EyeOff,
  LayoutGrid,
  Layers,
  Network,
  PanelRight,
  RefreshCw,
  Sparkles,
  Tag,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  GraphCommunityDTO,
  GraphEdgeDTO,
  GraphNodeDTO,
  GraphSnapshotDTO,
  StatusPayload,
} from '../api';

export type SelectionTarget =
  | { kind: 'node'; item: GraphNodeDTO }
  | { kind: 'edge'; item: GraphEdgeDTO }
  | { kind: 'community'; item: GraphCommunityDTO }
  | null;

type LayoutMode = 'constellation' | 'partition' | 'force';
type EdgeLabelMode = 'auto' | 'all' | 'none';

interface PositionedNode {
  id: string;
  kind: 'entity' | 'community';
  x: number;
  y: number;
  label: string;
  sublabel: string;
  groupId: string;
  groupColor: string;
  degree: number;
  rawNode?: GraphNodeDTO;
  rawCommunity?: GraphCommunityDTO;
}

interface GroupZoneBox {
  groupId: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  entityCount: number;
  edgeCount: number;
}

interface LayoutResult {
  nodes: PositionedNode[];
  zones: GroupZoneBox[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

interface GraphCanvasProps {
  theme: 'light' | 'dark';
  status: StatusPayload | null;
  snapshot: GraphSnapshotDTO | null;
  selectedGroup: string;
  selection: SelectionTarget;
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  loading: boolean;
  dbConfiguredHint?: boolean;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onSelectGroup: (group: string) => void;
  onSelect: (target: SelectionTarget) => void;
  onRefresh: () => void;
  onOpenConfig: () => void;
}

const CARD_W = 200;
const CARD_H = 66;
const STAR_MIN_DX = 166;
const STAR_MIN_DY = 104;

const GROUP_PALETTE = [
  '#128afa', // Schale Azure
  '#24c2e8', // Kivotos Cyan
  '#f26d9e', // Sakura Accent
  '#6366f1', // Periwinkle Indigo
  '#0ea5e9', // Sky Blue
  '#14b8a6', // Mint Teal
  '#a855f7', // Soft Violet
  '#ec4899', // Rose Pink
];

export function getGroupColor(groupId: string): string {
  const fixed: Record<string, string> = {
    main: '#128afa',
    'graphiti-mcp': '#24c2e8',
    'reverse-engineering': '#6366f1',
  };
  if (fixed[groupId]) return fixed[groupId]!;
  let hash = 0;
  for (let i = 0; i < groupId.length; i++) {
    hash = (hash * 31 + groupId.charCodeAt(i)) >>> 0;
  }
  return GROUP_PALETTE[hash % GROUP_PALETTE.length]!;
}

function resolveBoxCollisions(
  coords: Array<{ x: number; y: number }>,
  minDx: number,
  minDy: number,
  passes: number,
): void {
  for (let pass = 0; pass < passes; pass++) {
    let moved = false;
    for (let i = 0; i < coords.length; i++) {
      const a = coords[i]!;
      for (let j = i + 1; j < coords.length; j++) {
        const b = coords[j]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const absX = Math.abs(dx);
        const absY = Math.abs(dy);
        if (absX < minDx && absY < minDy) {
          const overlapX = minDx - absX;
          const overlapY = minDy - absY;
          moved = true;
          if (overlapX < overlapY) {
            const push = (overlapX / 2 + 1) * (dx >= 0 ? 1 : -1);
            a.x -= push;
            b.x += push;
          } else {
            const push = (overlapY / 2 + 1) * (dy >= 0 ? 1 : -1);
            a.y -= push;
            b.y += push;
          }
        }
      }
    }
    if (!moved) break;
  }
}

/**
 * Constellation Star-Orbit Layout: arranges each group as a luminous orbital star cluster
 * with highest-degree core entities at the center and surrounding satellites in golden-angle rings.
 */
function computeConstellationLayout(
  nodes: GraphNodeDTO[],
  communities: GraphCommunityDTO[],
  edges: GraphEdgeDTO[],
  showCommunities: boolean,
): LayoutResult {
  const degreeMap = new Map<string, number>();
  const edgeCountByGroup = new Map<string, number>();
  for (const e of edges) {
    degreeMap.set(e.source_node_uuid, (degreeMap.get(e.source_node_uuid) ?? 0) + 1);
    degreeMap.set(e.target_node_uuid, (degreeMap.get(e.target_node_uuid) ?? 0) + 1);
    edgeCountByGroup.set(e.group_id, (edgeCountByGroup.get(e.group_id) ?? 0) + 1);
  }

  const byGroup = new Map<string, GraphNodeDTO[]>();
  const commByGroup = new Map<string, GraphCommunityDTO[]>();
  for (const n of nodes) {
    const g = n.group_id || 'main';
    (byGroup.get(g) ?? (byGroup.set(g, []), byGroup.get(g)!)).push(n);
  }
  if (showCommunities) {
    for (const c of communities) {
      const g = c.group_id || 'main';
      (commByGroup.get(g) ?? (commByGroup.set(g, []), commByGroup.get(g)!)).push(c);
    }
  }

  const groupIds = Array.from(new Set([...byGroup.keys(), ...commByGroup.keys()])).sort((a, b) => {
    const diff = (byGroup.get(b)?.length ?? 0) - (byGroup.get(a)?.length ?? 0);
    return diff !== 0 ? diff : a.localeCompare(b);
  });

  interface ClusterDraft {
    groupId: string;
    color: string;
    radius: number;
    entityCount: number;
    edgeCount: number;
    items: PositionedNode[];
  }

  const drafts: ClusterDraft[] = groupIds.map((groupId) => {
    const color = getGroupColor(groupId);
    const gNodes = [...(byGroup.get(groupId) ?? [])].sort((a, b) => {
      const dd = (degreeMap.get(b.uuid) ?? 0) - (degreeMap.get(a.uuid) ?? 0);
      return dd !== 0 ? dd : a.name.localeCompare(b.name);
    });
    const gComms = commByGroup.get(groupId) ?? [];

    const localCoords: Array<{ x: number; y: number }> = [];
    const items: PositionedNode[] = [];

    // Place entity nodes in concentric golden-angle orbits
    gNodes.forEach((n, i) => {
      const angle = i * 2.39996323;
      const dist = i === 0 ? 0 : 128 + Math.sqrt(i) * 106;
      const x = Math.cos(angle) * dist;
      const y = Math.sin(angle) * dist * 0.82;
      localCoords.push({ x, y });
      items.push({
        id: n.uuid,
        kind: 'entity',
        x,
        y,
        label: n.name,
        sublabel: n.labels.find((l) => l !== 'Entity') ?? '实体',
        groupId,
        groupColor: color,
        degree: degreeMap.get(n.uuid) ?? 0,
        rawNode: n,
      });
    });

    // Place communities along an outer halo arc
    const baseOuter = Math.max(185, 130 + Math.sqrt(Math.max(1, gNodes.length)) * 116);
    gComms.forEach((c, i) => {
      const angle = -Math.PI / 2 + ((i + 0.5) / Math.max(1, gComms.length)) * Math.PI * 2;
      const x = Math.cos(angle) * (baseOuter + 52);
      const y = Math.sin(angle) * (baseOuter + 52) * 0.82;
      localCoords.push({ x, y });
      items.push({
        id: c.uuid,
        kind: 'community',
        x,
        y,
        label: c.name,
        sublabel: '社区星云',
        groupId,
        groupColor: '#f05294',
        degree: 0,
        rawCommunity: c,
      });
    });

    resolveBoxCollisions(localCoords, STAR_MIN_DX, STAR_MIN_DY, 12);
    let maxR = 170;
    items.forEach((item, idx) => {
      const pt = localCoords[idx]!;
      item.x = pt.x;
      item.y = pt.y;
      maxR = Math.max(maxR, Math.hypot(pt.x, pt.y) + 96);
    });

    return {
      groupId,
      color,
      radius: maxR,
      entityCount: gNodes.length,
      edgeCount: edgeCountByGroup.get(groupId) ?? 0,
      items,
    };
  });

  const perRow = drafts.length <= 1 ? 1 : drafts.length <= 4 ? 2 : 3;
  const GAP = 120;
  const positioned: PositionedNode[] = [];
  const zones: GroupZoneBox[] = [];
  let rowTop = 60;

  for (let start = 0; start < drafts.length; start += perRow) {
    const slice = drafts.slice(start, start + perRow);
    const maxR = Math.max(...slice.map((d) => d.radius));
    let curLeft = 60;
    for (const draft of slice) {
      const cx = curLeft + draft.radius;
      const cy = rowTop + maxR;
      zones.push({
        groupId: draft.groupId,
        color: draft.color,
        x: cx - draft.radius,
        y: cy - draft.radius,
        width: draft.radius * 2,
        height: draft.radius * 2,
        cx,
        cy,
        radius: draft.radius,
        entityCount: draft.entityCount,
        edgeCount: draft.edgeCount,
      });
      for (const item of draft.items) {
        positioned.push({ ...item, x: cx + item.x, y: cy + item.y });
      }
      curLeft += draft.radius * 2 + GAP;
    }
    rowTop += maxR * 2 + GAP;
  }

  return finalizeBounds(positioned, zones);
}

function computePartitionedLayout(
  nodes: GraphNodeDTO[],
  communities: GraphCommunityDTO[],
  edges: GraphEdgeDTO[],
  showCommunities: boolean,
): LayoutResult {
  const degreeMap = new Map<string, number>();
  const edgeCountByGroup = new Map<string, number>();
  for (const e of edges) {
    degreeMap.set(e.source_node_uuid, (degreeMap.get(e.source_node_uuid) ?? 0) + 1);
    degreeMap.set(e.target_node_uuid, (degreeMap.get(e.target_node_uuid) ?? 0) + 1);
    edgeCountByGroup.set(e.group_id, (edgeCountByGroup.get(e.group_id) ?? 0) + 1);
  }

  const groupNodesMap = new Map<string, GraphNodeDTO[]>();
  const groupCommsMap = new Map<string, GraphCommunityDTO[]>();
  for (const n of nodes) {
    const g = n.group_id || 'main';
    (groupNodesMap.get(g) ?? (groupNodesMap.set(g, []), groupNodesMap.get(g)!)).push(n);
  }
  if (showCommunities) {
    for (const c of communities) {
      const g = c.group_id || 'main';
      (groupCommsMap.get(g) ?? (groupCommsMap.set(g, []), groupCommsMap.get(g)!)).push(c);
    }
  }

  const groupIds = Array.from(new Set([...groupNodesMap.keys(), ...groupCommsMap.keys()])).sort(
    (a, b) => {
      const diff = (groupNodesMap.get(b)?.length ?? 0) - (groupNodesMap.get(a)?.length ?? 0);
      return diff !== 0 ? diff : a.localeCompare(b);
    },
  );

  const CELL_X = 248;
  const CELL_Y = 112;
  const ZONE_PAD_X = 36;
  const ZONE_PAD_TOP = 72;
  const ZONE_PAD_BOTTOM = 34;

  const drafts = groupIds.map((groupId) => {
    const color = getGroupColor(groupId);
    const gNodes = [...(groupNodesMap.get(groupId) ?? [])].sort((a, b) => {
      const degDiff = (degreeMap.get(b.uuid) ?? 0) - (degreeMap.get(a.uuid) ?? 0);
      return degDiff !== 0 ? degDiff : a.name.localeCompare(b.name);
    });
    const gComms = groupCommsMap.get(groupId) ?? [];

    const entityCols =
      gNodes.length === 0
        ? 1
        : groupIds.length === 1
          ? Math.max(2, Math.min(7, Math.ceil(Math.sqrt(gNodes.length * 1.45))))
          : Math.max(2, Math.min(5, Math.ceil(Math.sqrt(gNodes.length * 1.25))));
    const totalCols = Math.max(entityCols, gComms.length > 0 ? Math.min(5, gComms.length) : 1);

    const items: PositionedNode[] = [];
    let cursorY = ZONE_PAD_TOP + CARD_H / 2 + 4;

    if (gComms.length > 0) {
      gComms.forEach((comm, i) => {
        const col = i % totalCols;
        const row = Math.floor(i / totalCols);
        items.push({
          id: comm.uuid,
          kind: 'community',
          x: ZONE_PAD_X + CARD_W / 2 + col * CELL_X,
          y: cursorY + row * CELL_Y,
          label: comm.name,
          sublabel: '社区簇',
          groupId,
          groupColor: '#f05294',
          degree: 0,
          rawCommunity: comm,
        });
      });
      cursorY += Math.ceil(gComms.length / totalCols) * CELL_Y + 14;
    }

    gNodes.forEach((n, i) => {
      const col = i % entityCols;
      const row = Math.floor(i / entityCols);
      items.push({
        id: n.uuid,
        kind: 'entity',
        x: ZONE_PAD_X + CARD_W / 2 + col * CELL_X,
        y: cursorY + row * CELL_Y,
        label: n.name,
        sublabel: n.labels.find((l) => l !== 'Entity') ?? '实体',
        groupId,
        groupColor: color,
        degree: degreeMap.get(n.uuid) ?? 0,
        rawNode: n,
      });
    });

    const entityRows = Math.ceil(gNodes.length / entityCols);
    const usedCols = Math.max(1, Math.min(entityCols, gNodes.length), Math.min(totalCols, gComms.length));
    const width = Math.max(360, ZONE_PAD_X * 2 + (usedCols - 1) * CELL_X + CARD_W);
    const contentBottom =
      gNodes.length > 0 ? cursorY + (entityRows - 1) * CELL_Y + CARD_H / 2 : cursorY;
    const height = Math.max(190, contentBottom + ZONE_PAD_BOTTOM);

    return {
      groupId,
      color,
      width,
      height,
      entityCount: gNodes.length,
      edgeCount: edgeCountByGroup.get(groupId) ?? 0,
      items,
    };
  });

  const zonesPerRow = drafts.length <= 1 ? 1 : drafts.length <= 4 ? 2 : 3;
  const positioned: PositionedNode[] = [];
  const zones: GroupZoneBox[] = [];
  let rowY = 48;

  for (let rowStart = 0; rowStart < drafts.length; rowStart += zonesPerRow) {
    const rowSlice = drafts.slice(rowStart, rowStart + zonesPerRow);
    let colX = 48;
    let rowMaxH = 0;
    for (const draft of rowSlice) {
      zones.push({
        groupId: draft.groupId,
        color: draft.color,
        x: colX,
        y: rowY,
        width: draft.width,
        height: draft.height,
        cx: colX + draft.width / 2,
        cy: rowY + draft.height / 2,
        radius: Math.max(draft.width, draft.height) / 2,
        entityCount: draft.entityCount,
        edgeCount: draft.edgeCount,
      });
      for (const item of draft.items) {
        positioned.push({ ...item, x: colX + item.x, y: rowY + item.y });
      }
      colX += draft.width + 88;
      rowMaxH = Math.max(rowMaxH, draft.height);
    }
    rowY += rowMaxH + 80;
  }

  return finalizeBounds(positioned, zones);
}

function computeForceLayout(
  nodes: GraphNodeDTO[],
  communities: GraphCommunityDTO[],
  edges: GraphEdgeDTO[],
  showCommunities: boolean,
): LayoutResult {
  const degreeMap = new Map<string, number>();
  const edgeCountByGroup = new Map<string, number>();
  for (const e of edges) {
    degreeMap.set(e.source_node_uuid, (degreeMap.get(e.source_node_uuid) ?? 0) + 1);
    degreeMap.set(e.target_node_uuid, (degreeMap.get(e.target_node_uuid) ?? 0) + 1);
    edgeCountByGroup.set(e.group_id, (edgeCountByGroup.get(e.group_id) ?? 0) + 1);
  }

  const uniqueGroups = Array.from(new Set(nodes.map((n) => n.group_id || 'main'))).sort();
  const groupAnchor = new Map<string, { x: number; y: number }>();
  const anchorCols = uniqueGroups.length <= 1 ? 1 : uniqueGroups.length <= 4 ? 2 : 3;
  uniqueGroups.forEach((g, idx) => {
    groupAnchor.set(g, {
      x: 600 + (idx % anchorCols) * 1400,
      y: 500 + Math.floor(idx / anchorCols) * 1120,
    });
  });

  const groupLocalIdx = new Map<string, number>();
  const coords = nodes.map((n) => {
    const g = n.group_id || 'main';
    const localI = groupLocalIdx.get(g) ?? 0;
    groupLocalIdx.set(g, localI + 1);
    const anchor = groupAnchor.get(g) ?? { x: 600, y: 500 };
    const angle = localI * 2.3999632;
    const radius = localI === 0 ? 0 : 150 + Math.sqrt(localI + 1) * 130;
    return {
      id: n.uuid,
      groupId: g,
      x: anchor.x + Math.cos(angle) * radius,
      y: anchor.y + Math.sin(angle) * radius * 0.8,
      vx: 0,
      vy: 0,
    };
  });

  const idxById = new Map(coords.map((c, i) => [c.id, i]));
  const iterations =
    nodes.length > 1 ? Math.min(44, Math.max(18, Math.round(900 / Math.sqrt(nodes.length)))) : 0;

  for (let iter = 0; iter < iterations; iter++) {
    for (let i = 0; i < coords.length; i++) {
      const a = coords[i]!;
      for (let j = i + 1; j < coords.length; j++) {
        const b = coords[j]!;
        const dx = b.x - a.x || 1;
        const dy = b.y - a.y || 1;
        const distSq = dx * dx + dy * dy + 400;
        const dist = Math.sqrt(distSq);
        const force = (a.groupId === b.groupId ? 62000 : 115000) / distSq;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }
    for (const edge of edges) {
      const si = idxById.get(edge.source_node_uuid);
      const ti = idxById.get(edge.target_node_uuid);
      if (si === undefined || ti === undefined || si === ti) continue;
      const a = coords[si]!;
      const b = coords[ti]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const force = (dist - 245) * 0.032;
      a.vx += (dx / dist) * force;
      a.vy += (dy / dist) * force;
      b.vx -= (dx / dist) * force;
      b.vy -= (dy / dist) * force;
    }
    for (const c of coords) {
      const anchor = groupAnchor.get(c.groupId) ?? { x: 600, y: 500 };
      c.vx = (c.vx + (anchor.x - c.x) * 0.015) * 0.78;
      c.vy = (c.vy + (anchor.y - c.y) * 0.015) * 0.78;
      c.x += c.vx;
      c.y += c.vy;
    }
    if (iter % 6 === 5) resolveBoxCollisions(coords, STAR_MIN_DX, STAR_MIN_DY, 2);
  }
  resolveBoxCollisions(coords, STAR_MIN_DX, STAR_MIN_DY, 12);

  const positioned: PositionedNode[] = nodes.map((n, i) => {
    const c = coords[i]!;
    const g = n.group_id || 'main';
    return {
      id: n.uuid,
      kind: 'entity',
      x: c.x,
      y: c.y,
      label: n.name,
      sublabel: n.labels.find((l) => l !== 'Entity') ?? '实体',
      groupId: g,
      groupColor: getGroupColor(g),
      degree: degreeMap.get(n.uuid) ?? 0,
      rawNode: n,
    };
  });

  const zones: GroupZoneBox[] = [];
  for (const g of uniqueGroups) {
    const gItems = positioned.filter((p) => p.groupId === g);
    if (gItems.length === 0) continue;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of gItems) {
      minX = Math.min(minX, p.x - 90);
      maxX = Math.max(maxX, p.x + 90);
      minY = Math.min(minY, p.y - 60);
      maxY = Math.max(maxY, p.y + 60);
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const radius = Math.max(maxX - cx, maxY - cy) + 46;
    zones.push({
      groupId: g,
      color: getGroupColor(g),
      x: minX - 36,
      y: minY - 62,
      width: maxX - minX + 72,
      height: maxY - minY + 94,
      cx,
      cy,
      radius,
      entityCount: gItems.length,
      edgeCount: edgeCountByGroup.get(g) ?? 0,
    });
  }

  if (showCommunities && communities.length > 0) {
    const topY = zones.reduce((acc, z) => Math.min(acc, z.y), 100) - 94;
    communities.forEach((comm, i) => {
      positioned.push({
        id: comm.uuid,
        kind: 'community',
        x: 160 + i * 220,
        y: topY,
        label: comm.name,
        sublabel: '社区星云',
        groupId: comm.group_id,
        groupColor: '#f05294',
        degree: 0,
        rawCommunity: comm,
      });
    });
  }

  return finalizeBounds(positioned, zones);
}

function finalizeBounds(nodes: PositionedNode[], zones: GroupZoneBox[]): LayoutResult {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const z of zones) {
    minX = Math.min(minX, z.x);
    minY = Math.min(minY, z.y);
    maxX = Math.max(maxX, z.x + z.width);
    maxY = Math.max(maxY, z.y + z.height);
  }
  for (const n of nodes) {
    minX = Math.min(minX, n.x - 110);
    maxX = Math.max(maxX, n.x + 110);
    minY = Math.min(minY, n.y - 60);
    maxY = Math.max(maxY, n.y + 60);
  }
  if (!Number.isFinite(minX)) {
    minX = 0; minY = 0; maxX = 800; maxY = 500;
  }
  return { nodes, zones, bounds: { minX, minY, maxX, maxY } };
}

export const GraphCanvas: React.FC<GraphCanvasProps> = ({
  theme,
  status,
  snapshot,
  selectedGroup,
  selection,
  highlightedNodeIds,
  highlightedEdgeIds,
  loading,
  dbConfiguredHint = false,
  drawerOpen,
  onToggleDrawer,
  onSelectGroup,
  onSelect,
  onRefresh,
  onOpenConfig,
}) => {
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('constellation');
  const [edgeLabelMode, setEdgeLabelMode] = useState<EdgeLabelMode>('auto');
  const [showCommunities, setShowCommunities] = useState(true);
  const [hideInvalidated, setHideInvalidated] = useState(false);
  const [hoveredNode, setHoveredNode] = useState<PositionedNode | null>(null);
  const [hoveredEdge, setHoveredEdge] = useState<GraphEdgeDTO | null>(null);
  const [transform, setTransform] = useState({ x: 0, y: 0, scale: 1 });
  const [manualOffsets, setManualOffsets] = useState<Record<string, { x: number; y: number }>>({});
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragState = useRef<
    | { type: 'pan'; startX: number; startY: number; origX: number; origY: number }
    | { type: 'node'; id: string; startX: number; startY: number; origX: number; origY: number }
    | null
  >(null);

  const isDark = theme === 'dark';
  const palette = useMemo(
    () =>
      isDark
        ? {
            ringBg: 'rgba(18, 34, 62, 0.45)',
            labelBg: 'rgba(15, 27, 48, 0.92)',
            labelBorder: 'rgba(56, 165, 255, 0.3)',
            title: '#f0f7ff',
            muted: '#94acc9',
            edge: 'rgba(56, 165, 255, 0.38)',
            edgeInvalid: '#f43f5e',
            cardBg: 'rgba(18, 32, 56, 0.94)',
          }
        : {
            ringBg: 'rgba(240, 248, 255, 0.72)',
            labelBg: 'rgba(255, 255, 255, 0.96)',
            labelBorder: 'rgba(18, 138, 250, 0.2)',
            title: '#0f213e',
            muted: '#647996',
            edge: 'rgba(18, 138, 250, 0.34)',
            edgeInvalid: '#e11d48',
            cardBg: 'rgba(255, 255, 255, 0.98)',
          },
    [isDark],
  );

  const visibleEdges = useMemo(() => {
    const all = snapshot?.edges ?? [];
    return hideInvalidated ? all.filter((e) => !e.invalid_at && !e.expired_at) : all;
  }, [snapshot?.edges, hideInvalidated]);

  const layout = useMemo(() => {
    const nodes = snapshot?.nodes ?? [];
    const communities = snapshot?.communities ?? [];
    if (layoutMode === 'constellation') {
      return computeConstellationLayout(nodes, communities, visibleEdges, showCommunities);
    }
    if (layoutMode === 'partition') {
      return computePartitionedLayout(nodes, communities, visibleEdges, showCommunities);
    }
    return computeForceLayout(nodes, communities, visibleEdges, showCommunities);
  }, [snapshot?.nodes, snapshot?.communities, visibleEdges, showCommunities, layoutMode]);

  const fitToView = useCallback((bounds: LayoutResult['bounds']) => {
    const el = stageRef.current;
    const stageW = el?.clientWidth || 1060;
    const stageH = el?.clientHeight || 680;
    const bboxW = Math.max(280, bounds.maxX - bounds.minX);
    const bboxH = Math.max(220, bounds.maxY - bounds.minY);
    const padX = 56;
    const padY = 82;
    const rawScale = Math.min((stageW - padX * 2) / bboxW, (stageH - padY * 2) / bboxH);
    const scale = Math.min(1.05, Math.max(0.14, rawScale));
    const x = (stageW - bboxW * scale) / 2 - bounds.minX * scale;
    const y = (stageH - bboxH * scale) / 2 - bounds.minY * scale;
    setTransform({ x, y, scale });
  }, []);

  useEffect(() => {
    setManualOffsets({});
    if (layout.nodes.length > 0) fitToView(layout.bounds);
  }, [selectedGroup, layoutMode, layout.nodes.length, layout.zones.length, fitToView]);

  const nodesWithOffsets = useMemo(
    () =>
      layout.nodes.map((n) => {
        const off = manualOffsets[n.id];
        return off ? { ...n, x: n.x + off.x, y: n.y + off.y } : n;
      }),
    [layout.nodes, manualOffsets],
  );

  const posMap = useMemo(
    () => new Map(nodesWithOffsets.map((n) => [n.id, n])),
    [nodesWithOffsets],
  );

  const focusContext = useMemo(() => {
    const hasHighlight = highlightedNodeIds.size > 0 || highlightedEdgeIds.size > 0;
    if (!selection && !hasHighlight && !hoveredNode) {
      return { active: false, nodeIds: new Set<string>(), edgeIds: new Set<string>() };
    }
    const nodeIds = new Set<string>(highlightedNodeIds);
    const edgeIds = new Set<string>(highlightedEdgeIds);
    const activeNodeId =
      selection?.kind === 'node' ? selection.item.uuid : hoveredNode?.id ?? null;

    if (activeNodeId) {
      nodeIds.add(activeNodeId);
      for (const e of visibleEdges) {
        if (e.source_node_uuid === activeNodeId || e.target_node_uuid === activeNodeId) {
          edgeIds.add(e.uuid);
          nodeIds.add(e.source_node_uuid);
          nodeIds.add(e.target_node_uuid);
        }
      }
    } else if (selection?.kind === 'edge') {
      edgeIds.add(selection.item.uuid);
      nodeIds.add(selection.item.source_node_uuid);
      nodeIds.add(selection.item.target_node_uuid);
    } else if (selection?.kind === 'community') {
      nodeIds.add(selection.item.uuid);
      for (const ce of snapshot?.community_edges ?? []) {
        if (ce.source_node_uuid === selection.item.uuid) nodeIds.add(ce.target_node_uuid);
      }
    }
    return { active: true, nodeIds, edgeIds };
  }, [selection, hoveredNode, highlightedNodeIds, highlightedEdgeIds, visibleEdges, snapshot?.community_edges]);

  const edgeCurveOffsetMap = useMemo(() => {
    const pairCount = new Map<string, number>();
    const pairSeen = new Map<string, number>();
    for (const e of visibleEdges) {
      const key =
        e.source_node_uuid < e.target_node_uuid
          ? `${e.source_node_uuid}|${e.target_node_uuid}`
          : `${e.target_node_uuid}|${e.source_node_uuid}`;
      pairCount.set(key, (pairCount.get(key) ?? 0) + 1);
    }
    const offsets = new Map<string, number>();
    for (const e of visibleEdges) {
      const key =
        e.source_node_uuid < e.target_node_uuid
          ? `${e.source_node_uuid}|${e.target_node_uuid}`
          : `${e.target_node_uuid}|${e.source_node_uuid}`;
      const total = pairCount.get(key) ?? 1;
      const idx = pairSeen.get(key) ?? 0;
      pairSeen.set(key, idx + 1);
      offsets.set(e.uuid, total === 1 ? 18 : (idx - (total - 1) / 2) * 34);
    }
    return offsets;
  }, [visibleEdges]);

  const handleStageMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
    if ((e.target as HTMLElement).closest('[data-graph-interactive="true"]')) return;
    dragState.current = {
      type: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      origX: transform.x,
      origY: transform.y,
    };
  };

  const handleNodeMouseDown = (e: React.MouseEvent, node: PositionedNode) => {
    e.stopPropagation();
    const off = manualOffsets[node.id] ?? { x: 0, y: 0 };
    dragState.current = {
      type: 'node',
      id: node.id,
      startX: e.clientX,
      startY: e.clientY,
      origX: off.x,
      origY: off.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const st = dragState.current;
    if (!st) return;
    if (st.type === 'pan') {
      setTransform((t) => ({
        ...t,
        x: st.origX + (e.clientX - st.startX),
        y: st.origY + (e.clientY - st.startY),
      }));
    } else {
      const dx = (e.clientX - st.startX) / transform.scale;
      const dy = (e.clientY - st.startY) / transform.scale;
      setManualOffsets((prev) => ({
        ...prev,
        [st.id]: { x: st.origX + dx, y: st.origY + dy },
      }));
    }
  };

  const handleMouseUp = () => {
    dragState.current = null;
  };

  const handleWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    const rect = stageRef.current?.getBoundingClientRect();
    setTransform((t) => {
      const nextScale = Math.min(2.6, Math.max(0.12, t.scale * factor));
      if (!rect) return { ...t, scale: nextScale };
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const ratio = nextScale / t.scale;
      return { x: mx - (mx - t.x) * ratio, y: my - (my - t.y) * ratio, scale: nextScale };
    });
  };

  const dbState: 'connecting' | 'online' | 'offline' =
    status === null ? 'connecting' : status.status === 'ok' ? 'online' : 'offline';
  const isConfigured = Boolean(status?.database.configured ?? dbConfiguredHint);
  const isStageLoading = dbState === 'connecting' || (loading && !snapshot);
  const counts = snapshot?.counts;
  const denseGraph = visibleEdges.length > 26;
  const isStarRender = layoutMode !== 'partition';

  return (
    <section className="canvas-frame" aria-label="星盘知识图谱画布">
      {/* Top Floating Pill HUD */}
      <div className="canvas-hud-top">
        <div className="hud-pill-group">
          <button
            type="button"
            className={`hud-btn ${layoutMode === 'constellation' ? 'active' : ''}`}
            onClick={() => setLayoutMode('constellation')}
          >
            <Sparkles size={13} /> 星盘星轨
          </button>
          <button
            type="button"
            className={`hud-btn ${layoutMode === 'force' ? 'active' : ''}`}
            onClick={() => setLayoutMode('force')}
          >
            <Network size={13} /> 力导星团
          </button>
          <button
            type="button"
            className={`hud-btn ${layoutMode === 'partition' ? 'active' : ''}`}
            onClick={() => setLayoutMode('partition')}
          >
            <LayoutGrid size={13} /> 分组卡片
          </button>
          <span className="hud-sep" />
          <button
            type="button"
            className={`hud-btn ${edgeLabelMode !== 'none' ? 'active' : ''}`}
            onClick={() =>
              setEdgeLabelMode((m) => (m === 'auto' ? 'all' : m === 'all' ? 'none' : 'auto'))
            }
          >
            <Tag size={13} />
            关系：{edgeLabelMode === 'auto' ? '智能' : edgeLabelMode === 'all' ? '全显' : '隐'}
          </button>
          <button
            type="button"
            className={`hud-btn ${hideInvalidated ? 'active' : ''}`}
            onClick={() => setHideInvalidated((v) => !v)}
          >
            {hideInvalidated ? <EyeOff size={13} /> : <Eye size={13} />}
            {hideInvalidated ? '仅有效' : '全时线'}
          </button>
          <button
            type="button"
            className={`hud-btn ${showCommunities ? 'active' : ''}`}
            onClick={() => setShowCommunities((v) => !v)}
          >
            <Layers size={13} /> 社区
          </button>
        </div>

        <div className="hud-pill-group">
          <button
            type="button"
            className="hud-btn icon"
            onClick={() => setTransform((t) => ({ ...t, scale: Math.min(2.6, t.scale * 1.2) }))}
            title="放大"
          >
            <ZoomIn size={14} />
          </button>
          <button
            type="button"
            className="hud-btn icon"
            onClick={() => setTransform((t) => ({ ...t, scale: Math.max(0.12, t.scale * 0.82) }))}
            title="缩小"
          >
            <ZoomOut size={14} />
          </button>
          <button
            type="button"
            className="hud-btn icon"
            onClick={() => {
              setManualOffsets({});
              fitToView(layout.bounds);
            }}
            title="居中适应星图"
          >
            <Crosshair size={14} />
          </button>
          <span className="hud-sep" />
          <button type="button" className="hud-btn" onClick={onRefresh} disabled={loading}>
            <RefreshCw size={13} /> {loading ? '同步中' : '刷新'}
          </button>
          <button
            type="button"
            className={`hud-btn ${drawerOpen ? 'active' : ''}`}
            onClick={onToggleDrawer}
          >
            <PanelRight size={13} /> 图鉴栏
          </button>
        </div>
      </div>

      {/* Main SVG Stage */}
      <div className="canvas-svg-host" ref={stageRef}>
        {nodesWithOffsets.length === 0 ? (
          <div
            style={{
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 24,
            }}
          >
            <div
              className="moe-subcard"
              style={{ maxWidth: 440, textAlign: 'center', alignItems: 'center', padding: 28 }}
              role={isStageLoading ? 'status' : undefined}
              aria-live={isStageLoading ? 'polite' : undefined}
            >
              <div className="passcode-avatar-ring" style={{ width: 88, height: 88 }}>
                <img
                  src="/assets/schale-avatar.jpg?v=7"
                  alt="Astra"
                  className="chibi-img"
                />
              </div>
              <strong style={{ color: 'var(--text-strong)', fontSize: 16 }}>
                {isStageLoading
                  ? '正在连接并加载知识星图...'
                  : dbState === 'online'
                    ? '当前分区暂无实体星核'
                    : isConfigured
                      ? 'MySQL 5.7 连接异常'
                      : '尚未连接 MySQL 5.7 记忆库'}
              </strong>
              <div className="muted" style={{ fontSize: 13 }}>
                {isStageLoading
                  ? isConfigured
                    ? '已检测到 MySQL 5.7 配置，正在同步分区节点与双时态关系...'
                    : '正在同步云端记忆库与星图节点...'
                  : dbState === 'online'
                    ? `分区「${selectedGroup === '__all__' ? '全部' : selectedGroup}」暂无实体节点，前往「记忆录入」写入第一条记忆即可点亮星图。`
                    : status?.database.error ||
                      (isConfigured
                        ? '已配置 MySQL 5.7 数据库，但当前连接失败或超时，请前往「系统设置」排查连通性与凭据。'
                        : '前往「系统设置」完成 MySQL 5.7 连接并一键初始化 16 张表即可开始。')}
              </div>
              {!isStageLoading && dbState === 'offline' && (
                <button type="button" className="btn-primary" onClick={onOpenConfig}>
                  <Database size={14} /> {isConfigured ? '检查数据库设置' : '前往系统设置'}
                </button>
              )}
            </div>
          </div>
        ) : (
          <svg
            width="100%"
            height="100%"
            onMouseDown={handleStageMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={() => {
              handleMouseUp();
              setHoveredNode(null);
              setHoveredEdge(null);
            }}
            onWheel={handleWheel}
            onClick={() => {
              if (selection) onSelect(null);
            }}
            style={{ display: 'block', userSelect: 'none' }}
          >
            <defs>
              <linearGradient id="astra-grad-svg" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#ff6aa8" />
                <stop offset="52%" stopColor="#f472b6" />
                <stop offset="100%" stopColor="#a879ff" />
              </linearGradient>
              <filter id="star-glow" x="-45%" y="-45%" width="190%" height="190%">
                <feGaussianBlur stdDeviation="4.5" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <marker id="star-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
                <path d="M0,0 L0,6 L6,3 z" fill="#d972ad" fillOpacity="0.72" />
              </marker>
              <marker id="star-arrow-hi" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto">
                <path d="M0,0 L0,7 L7,3.5 z" fill="#f05294" />
              </marker>
              <marker id="star-arrow-bad" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
                <path d="M0,0 L0,6 L6,3 z" fill="#e11d5a" />
              </marker>
            </defs>

            <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.scale})`}>
              {/* Star-Orbit Rings (constellation/force) OR Frosted Trays (partition) */}
              {layout.zones.map((zone, idx) => {
                const isSingle = selectedGroup === zone.groupId;
                if (isStarRender) {
                  return (
                    <g key={`orbit-${zone.groupId}`}>
                      {/* Outer luminous star-sector orbit halo */}
                      <circle
                        cx={zone.cx}
                        cy={zone.cy}
                        r={zone.radius}
                        fill={palette.ringBg}
                        stroke={zone.color}
                        strokeOpacity={0.34}
                        strokeWidth={1.4}
                        strokeDasharray="10 6"
                      />
                      <circle
                        cx={zone.cx}
                        cy={zone.cy}
                        r={zone.radius * 0.62}
                        fill="none"
                        stroke={zone.color}
                        strokeOpacity={0.14}
                        strokeWidth={1}
                      />
                      <circle
                        cx={zone.cx}
                        cy={zone.cy}
                        r={zone.radius * 0.3}
                        fill="none"
                        stroke={zone.color}
                        strokeOpacity={0.12}
                        strokeWidth={1}
                      />
                      {/* Sector floating crown badge at top of orbit */}
                      <g
                        data-graph-interactive="true"
                        style={{ cursor: 'pointer' }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onSelectGroup(isSingle ? '__all__' : zone.groupId);
                        }}
                      >
                        <rect
                          x={zone.cx - 126}
                          y={zone.cy - zone.radius - 18}
                          width={252}
                          height={34}
                          rx={17}
                          fill={isSingle ? 'url(#astra-grad-svg)' : palette.labelBg}
                          stroke={zone.color}
                          strokeOpacity={isSingle ? 0 : 0.55}
                          strokeWidth={1.25}
                        />
                        <text
                          x={zone.cx}
                          y={zone.cy - zone.radius + 3}
                          textAnchor="middle"
                          fill={isSingle ? '#ffffff' : palette.title}
                          fontFamily="Outfit, Noto Sans SC, sans-serif"
                          fontSize={12.5}
                          fontWeight={700}
                        >
                          ✦ {zone.groupId} · {zone.entityCount}星 {isSingle ? '（返回全星域）' : '→'}
                        </text>
                      </g>
                    </g>
                  );
                }

                // Partition tray mode
                return (
                  <g key={`tray-${zone.groupId}`}>
                    <rect
                      x={zone.x}
                      y={zone.y}
                      width={zone.width}
                      height={zone.height}
                      rx={22}
                      fill={palette.ringBg}
                      stroke={zone.color}
                      strokeOpacity={0.32}
                      strokeWidth={1.3}
                    />
                    <text
                      x={zone.x + 20}
                      y={zone.y + 30}
                      fill={palette.title}
                      fontFamily="Outfit, Noto Sans SC, sans-serif"
                      fontSize={14}
                      fontWeight={800}
                    >
                      ✦ {zone.groupId}{' '}
                      <tspan fill={zone.color} fontSize={11} fontFamily="JetBrains Mono, monospace">
                        SECTOR {String(idx + 1).padStart(2, '0')}
                      </tspan>
                    </text>
                    <g
                      data-graph-interactive="true"
                      style={{ cursor: 'pointer' }}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        onSelectGroup(isSingle ? '__all__' : zone.groupId);
                      }}
                    >
                      <rect
                        x={zone.x + zone.width - 114}
                        y={zone.y + 12}
                        width={98}
                        height={26}
                        rx={13}
                        fill={isSingle ? 'url(#astra-grad-svg)' : palette.labelBg}
                        stroke={zone.color}
                        strokeOpacity={0.5}
                      />
                      <text
                        x={zone.x + zone.width - 65}
                        y={zone.y + 28.5}
                        textAnchor="middle"
                        fill={isSingle ? '#ffffff' : zone.color}
                        fontFamily="Noto Sans SC, sans-serif"
                        fontSize={11}
                        fontWeight={700}
                      >
                        {isSingle ? '← 返回全部' : '聚焦星域 →'}
                      </text>
                    </g>
                  </g>
                );
              })}

              {/* Community links */}
              {showCommunities &&
                (snapshot?.community_edges ?? []).map((ce) => {
                  const src = posMap.get(ce.source_node_uuid);
                  const dst = posMap.get(ce.target_node_uuid);
                  if (!src || !dst) return null;
                  const dimmed =
                    focusContext.active &&
                    !focusContext.nodeIds.has(src.id) &&
                    !focusContext.nodeIds.has(dst.id);
                  return (
                    <line
                      key={ce.uuid}
                      x1={src.x}
                      y1={src.y}
                      x2={dst.x}
                      y2={dst.y}
                      stroke="#f05294"
                      strokeOpacity={dimmed ? 0.06 : 0.25}
                      strokeWidth={1.1}
                      strokeDasharray="4 5"
                    />
                  );
                })}

              {/* Starlight Orbital Fact Curves */}
              {visibleEdges.map((edge) => {
                const src = posMap.get(edge.source_node_uuid);
                const dst = posMap.get(edge.target_node_uuid);
                if (!src || !dst) return null;
                const isSelected = selection?.kind === 'edge' && selection.item.uuid === edge.uuid;
                const isHovered = hoveredEdge?.uuid === edge.uuid;
                const isFocused = focusContext.edgeIds.has(edge.uuid);
                const isHi = isSelected || isHovered || isFocused;
                const isDimmed = focusContext.active && !isHi;
                const isInvalid = Boolean(edge.invalid_at || edge.expired_at);

                const dx = dst.x - src.x;
                const dy = dst.y - src.y;
                const len = Math.sqrt(dx * dx + dy * dy) || 1;
                const pad = isStarRender ? Math.min(28, len * 0.25) : Math.min(82, len * 0.32);
                const x1 = src.x + (dx / len) * pad;
                const y1 = src.y + (dy / len) * pad;
                const x2 = dst.x - (dx / len) * pad;
                const y2 = dst.y - (dy / len) * pad;

                const offset = edgeCurveOffsetMap.get(edge.uuid) ?? 18;
                const cx = (x1 + x2) / 2 + (-dy / len) * offset;
                const cy = (y1 + y2) / 2 + (dx / len) * offset;
                const lx = 0.25 * x1 + 0.5 * cx + 0.25 * x2;
                const ly = 0.25 * y1 + 0.5 * cy + 0.25 * y2;

                const showLabel =
                  edgeLabelMode === 'all' || isHi || (edgeLabelMode === 'auto' && !denseGraph);

                return (
                  <g
                    key={edge.uuid}
                    data-graph-interactive="true"
                    style={{ cursor: 'pointer' }}
                    opacity={isDimmed ? 0.12 : denseGraph && !isHi ? 0.45 : 0.94}
                    onMouseEnter={() => setHoveredEdge(edge)}
                    onMouseLeave={() => setHoveredEdge((p) => (p?.uuid === edge.uuid ? null : p))}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onSelect({ kind: 'edge', item: edge });
                    }}
                  >
                    <path d={`M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`} fill="none" stroke="transparent" strokeWidth={14} />
                    <path
                      d={`M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`}
                      fill="none"
                      stroke={isHi ? 'url(#astra-grad-svg)' : isInvalid ? palette.edgeInvalid : palette.edge}
                      strokeWidth={isHi ? 2.4 : 1.2}
                      strokeDasharray={isInvalid ? '5 4' : undefined}
                      markerEnd={
                        isHi
                          ? 'url(#star-arrow-hi)'
                          : isInvalid
                            ? 'url(#star-arrow-bad)'
                            : 'url(#star-arrow)'
                      }
                    />
                    {showLabel && (
                      <>
                        <rect
                          x={lx - 54}
                          y={ly - 10}
                          width={108}
                          height={20}
                          rx={10}
                          fill={palette.labelBg}
                          stroke={isHi ? '#f472b6' : palette.labelBorder}
                          strokeWidth={1}
                        />
                        <text
                          x={lx}
                          y={ly + 3.5}
                          textAnchor="middle"
                          fill={isHi ? '#f472b6' : isInvalid ? palette.edgeInvalid : palette.title}
                          fontFamily="JetBrains Mono, Noto Sans SC, monospace"
                          fontSize={9.5}
                          fontWeight={600}
                        >
                          {edge.name.length > 14 ? `${edge.name.slice(0, 13)}…` : edge.name}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}

              {/* Nodes: Luminous Anime Crystal Stars (constellation/force) OR Crystal Cards (partition) */}
              {nodesWithOffsets.map((node) => {
                const isSelected =
                  (selection?.kind === 'node' && selection.item.uuid === node.id) ||
                  (selection?.kind === 'community' && selection.item.uuid === node.id);
                const isFocused = focusContext.nodeIds.has(node.id);
                const active = isSelected || highlightedNodeIds.has(node.id);
                const isDimmed = focusContext.active && !isFocused;
                const isMajor = node.kind === 'community' || node.degree >= 4;

                if (isStarRender) {
                  const r = isMajor ? 22 : 15;
                  return (
                    <g
                      key={node.id}
                      data-graph-interactive="true"
                      transform={`translate(${node.x}, ${node.y})`}
                      opacity={isDimmed ? 0.18 : 1}
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setHoveredNode(node)}
                      onMouseLeave={() => setHoveredNode((p) => (p?.id === node.id ? null : p))}
                      onMouseDown={(ev) => handleNodeMouseDown(ev, node)}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        if (node.rawNode) onSelect({ kind: 'node', item: node.rawNode });
                        else if (node.rawCommunity)
                          onSelect({ kind: 'community', item: node.rawCommunity });
                      }}
                    >
                      {/* Outer aura ring */}
                      {(active || isMajor) && (
                        <circle
                          cx={0}
                          cy={0}
                          r={r + (active ? 11 : 7)}
                          fill="none"
                          stroke={active ? 'url(#astra-grad-svg)' : node.groupColor}
                          strokeOpacity={active ? 0.9 : 0.35}
                          strokeWidth={active ? 2.4 : 1.2}
                          strokeDasharray={active ? undefined : '4 4'}
                        />
                      )}
                      {/* Crystal star core */}
                      {isMajor ? (
                        <path
                          d={`M 0 ${-r} L ${r * 0.42} ${-r * 0.42} L ${r} 0 L ${r * 0.42} ${r * 0.42} L 0 ${r} L ${-r * 0.42} ${r * 0.42} L ${-r} 0 L ${-r * 0.42} ${-r * 0.42} Z`}
                          fill={active ? 'url(#astra-grad-svg)' : node.groupColor}
                          stroke="#ffffff"
                          strokeOpacity={0.85}
                          strokeWidth={1.6}
                          filter="url(#star-glow)"
                        />
                      ) : (
                        <>
                          <circle
                            cx={0}
                            cy={0}
                            r={r}
                            fill={palette.cardBg}
                            stroke={active ? 'url(#astra-grad-svg)' : node.groupColor}
                            strokeWidth={active ? 2.5 : 1.8}
                            filter={active ? 'url(#star-glow)' : undefined}
                          />
                          <circle
                            cx={0}
                            cy={0}
                            r={r * 0.46}
                            fill={active ? 'url(#astra-grad-svg)' : node.groupColor}
                          />
                        </>
                      )}

                      {/* Crisp pill nameplate underneath star */}
                      <rect
                        x={-68}
                        y={r + 8}
                        width={136}
                        height={24}
                        rx={12}
                        fill={active ? 'url(#astra-grad-svg)' : palette.labelBg}
                        stroke={active ? 'transparent' : palette.labelBorder}
                        strokeWidth={1}
                      />
                      <text
                        x={0}
                        y={r + 23.5}
                        textAnchor="middle"
                        fill={active ? '#ffffff' : palette.title}
                        fontFamily="Outfit, Noto Sans SC, sans-serif"
                        fontSize={11.5}
                        fontWeight={700}
                      >
                        {node.label.length > 11 ? `${node.label.slice(0, 10)}…` : node.label}
                      </text>
                    </g>
                  );
                }

                // Partition card mode
                return (
                  <g
                    key={node.id}
                    data-graph-interactive="true"
                    transform={`translate(${node.x - CARD_W / 2}, ${node.y - CARD_H / 2})`}
                    opacity={isDimmed ? 0.2 : 1}
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() => setHoveredNode(node)}
                    onMouseLeave={() => setHoveredNode((p) => (p?.id === node.id ? null : p))}
                    onMouseDown={(ev) => handleNodeMouseDown(ev, node)}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      if (node.rawNode) onSelect({ kind: 'node', item: node.rawNode });
                      else if (node.rawCommunity)
                        onSelect({ kind: 'community', item: node.rawCommunity });
                    }}
                  >
                    <rect
                      x={0}
                      y={0}
                      width={CARD_W}
                      height={CARD_H}
                      rx={14}
                      fill={palette.cardBg}
                      stroke={active ? 'url(#astra-grad-svg)' : palette.labelBorder}
                      strokeWidth={active ? 2.2 : 1.1}
                    />
                    <rect
                      x={8}
                      y={12}
                      width={4}
                      height={CARD_H - 24}
                      rx={2}
                      fill={active ? 'url(#astra-grad-svg)' : node.groupColor}
                    />
                    <text
                      x={20}
                      y={27}
                      fill={palette.title}
                      fontFamily="Outfit, Noto Sans SC, sans-serif"
                      fontWeight={700}
                      fontSize={12.5}
                    >
                      {node.label.length > 13 ? `${node.label.slice(0, 12)}…` : node.label}
                    </text>
                    <text
                      x={20}
                      y={50}
                      fill={palette.muted}
                      fontFamily="JetBrains Mono, Noto Sans SC, monospace"
                      fontSize={10}
                    >
                      {node.sublabel.slice(0, 8)} · {node.degree} 关联
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        )}
      </div>

      {/* Live Hover Intel Floating Card */}
      {(hoveredNode || hoveredEdge) && (
        <div className="graph-hover-card">
          {hoveredNode ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                <strong style={{ color: 'var(--text-strong)', fontSize: 13.5 }}>✦ {hoveredNode.label}</strong>
                <span className="chip sky">{hoveredNode.groupId}</span>
              </div>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                {hoveredNode.rawNode?.summary ||
                  hoveredNode.rawCommunity?.summary ||
                  `${hoveredNode.sublabel} · ${hoveredNode.degree} 条星轨关联（点击展开完整档案）`}
              </div>
            </>
          ) : hoveredEdge ? (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                <span className="chip sakura">{hoveredEdge.name}</span>
                <span className="mono muted" style={{ fontSize: 10.5 }}>
                  {hoveredEdge.invalid_at ? '历史失效' : '当前有效'}
                </span>
              </div>
              <div style={{ color: 'var(--text-strong)', fontSize: 12.5, marginTop: 5 }}>
                {hoveredEdge.fact}
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* Bottom Floating Metrics Pill */}
      <div className="canvas-hud-bottom">
        <div className="hud-metrics">
          <span>实体<strong>{counts?.entities ?? 0}</strong></span>
          <span>事实<strong>{counts?.edges ?? 0}</strong></span>
          <span>已失效<strong>{counts?.invalidated_edges ?? 0}</strong></span>
          <span>事件<strong>{counts?.episodes ?? 0}</strong></span>
          <span>社区<strong>{counts?.communities ?? 0}</strong></span>
        </div>
        <div className="hud-metrics">
          <strong className="mono">{Math.round(transform.scale * 100)}%</strong>
          <span>悬停预览 · 滚轮缩放 · 点击星核打开档案卡</span>
        </div>
      </div>
    </section>
  );
};
