/**
 * Legacy graph migration rules for the product preprocess/publish flow.
 *
 * This module owns everything about the old graph shape: retired nodes, moved
 * canvas positions, obsolete ports and edge rewrites. The topology module can
 * change without touching migration history and vice versa.
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export const RETIRED_NODE_IDS = new Set([
  'book-publish-draft',
  'script-outcome-publish',
  'script-outcome-draft',
  'script-outcome-fallback',
  'flow-output',
  'transform-fallback-category',
  // First/second review chains now live once in the「商品审阅补填」subflow.
  'script-build-review',
  'script-review-gate',
  'branch-review-pause',
  'review-confirm',
  'branch-review-decision',
  'script-cancel-outcome',
  'merge-auto-decision',
  'merge-review-decision',
  'script-revalidate',
  'script-build-platform-review',
  'review-platform-check',
  'branch-platform-decision',
  'script-cancel-platform-review',
  'script-revalidate-platform-review',
]);

/** Old canvas positions that would collide with the new category-branch nodes;
 *  migrate only the exact legacy defaults so manual layout changes survive. */
export const LEGACY_POSITIONS = {
  'script-preprocess': [{ x: 600, y: 0 }, { x: 1600, y: 0 }],
  'branch-ready': [{ x: 900, y: 0 }, { x: 1900, y: 0 }],
  'book-publish': [{ x: 1200, y: -100 }, { x: 2200, y: -100 }],
  'merge-business-outcome': [{ x: 1500, y: 0 }, { x: 5800, y: 0 }],
  'flow-business-outcome': [{ x: 1800, y: 0 }, { x: 6100, y: 0 }],
};

export function removeRetiredNodes(graph) {
  graph.nodes = graph.nodes.filter((node) => !RETIRED_NODE_IDS.has(node.id));
}

export function migrateLegacyPositions(graph) {
  const oldBusinessOutput = { 'merge-business-outcome': 4000, 'flow-business-outcome': 4300 };
  for (const node of graph.nodes) {
    const legacy = LEGACY_POSITIONS[node.id];
    if (legacy && (node.position?.x === legacy[0].x || node.position?.x === oldBusinessOutput[node.id]) && node.position?.y === legacy[0].y) {
      node.position = clone(legacy[1]);
    }
  }
}

export function migrateLegacyEdges(graph, nodes, managedTargets) {
  for (const edge of graph.edges) {
    if (RETIRED_NODE_IDS.has(edge.target) || managedTargets.has(edge.target)) continue;
    if (RETIRED_NODE_IDS.has(edge.source)) {
      throw new Error(`自定义连线 ${edge.id} 来自将被移除的节点 ${edge.source}，请先手动调整连线`);
    }
    if ((edge.source === nodes.branch.id && edge.sourceHandle === 'ready')
      || (edge.source === nodes.input.id && ['p-out-file', 'p-persist'].includes(edge.sourceHandle))) {
      throw new Error(`自定义连线 ${edge.id} 使用将被移除的端口 ${edge.sourceHandle}，请先手动调整连线`);
    }
  }
  const replacements = {
    'book-publish-draft': { source: nodes.publishNode.id, sourceHandle: 'outputs' },
    'script-outcome-publish': { source: nodes.publishNode.id, sourceHandle: 'outputs', srcPath: '$.outcome' },
    'script-outcome-draft': { source: nodes.publishNode.id, sourceHandle: 'outputs', srcPath: '$.outcome' },
    'script-outcome-fallback': { source: nodes.branch.id, sourceHandle: 'otherwise', srcPath: '$.outcome' },
    'flow-output': { source: nodes.preprocess.id, sourceHandle: 'output' },
  };
  graph.edges = graph.edges
    .filter((edge) => !RETIRED_NODE_IDS.has(edge.source) && !RETIRED_NODE_IDS.has(edge.target) && !managedTargets.has(edge.target))
    .map((edge) => {
      const replacement = replacements[edge.source];
      if (!replacement) return edge;
      const srcPath = replacement.srcPath ? `${replacement.srcPath}${(edge.srcPath ?? '$').slice(1)}` : edge.srcPath;
      return { ...edge, ...replacement, ...(srcPath ? { srcPath } : {}) };
    });
}
