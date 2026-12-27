/**
 * Deterministic layered layout for the managed product flow.
 *
 * The topology module only describes what the graph contains; where a node
 * sits on the canvas is presentation. Leaving positions to per-node literals
 * kept every node near y=0 and made the 31-node graph unreadable, so the canvas
 * layout is derived from the edges instead: columns follow the longest path
 * from the inputs, and nodes sharing a column are stacked without overlapping.
 * Nodes outside the managed set (e.g. a user-added custom node) are left where
 * the user put them.
 */

const COLUMN_GAP = 360;
const ROW_GAP = 80;
const MIN_NODE_HEIGHT = 96;
const HEADER_HEIGHT = 64;
const PORT_ROW_HEIGHT = 26;

function estimatePortRows(node) {
  const config = node.config ?? {};
  switch (node.type) {
    case 'flowInput':
      return config.params?.length ?? 0;
    case 'flowOutput':
      return 1;
    case 'book':
      // Book cards show their bound inputs plus the single output row; keep a
      // conservative estimate so a taller card never collides with its neighbour.
      return 5;
    case 'script': {
      const inputs = Object.keys(config.inputSchema?.properties ?? {}).length;
      return Math.max(inputs + 1, 2);
    }
    case 'transform':
      return (config.outputs?.length ?? 1) + 1;
    case 'branch':
      return 1 + (config.cases?.length ?? 0) + 1;
    case 'merge':
      return config.inputs?.length ?? 1;
    case 'review':
      return 2;
    case 'form':
      return (config.fields?.length ?? 1) + 1;
    default:
      return 2;
  }
}

export function estimateNodeHeight(node) {
  const rows = estimatePortRows(node);
  return Math.max(MIN_NODE_HEIGHT, HEADER_HEIGHT + PORT_ROW_HEIGHT * rows + 12);
}

export function layoutFlowGraph(graph, managedIds) {
  const nodes = graph.nodes.filter((node) => !managedIds || managedIds.has(node.id));
  if (!nodes.length) return graph;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const originalOrder = new Map(nodes.map((node, index) => [node.id, index]));
  const outgoing = new Map(nodes.map((node) => [node.id, new Set()]));
  const incoming = new Map(nodes.map((node) => [node.id, new Set()]));
  const indegree = new Map(nodes.map((node) => [node.id, 0]));

  for (const edge of graph.edges ?? []) {
    if (!byId.has(edge.source) || !byId.has(edge.target) || edge.source === edge.target) continue;
    if (outgoing.get(edge.source).has(edge.target)) continue;
    outgoing.get(edge.source).add(edge.target);
    incoming.get(edge.target).add(edge.source);
    indegree.set(edge.target, indegree.get(edge.target) + 1);
  }

  // Rank = longest path from a source. Kahn's order keeps the graph acyclic;
  // any leftover (a hand-drawn cycle) is appended in a final column rather than
  // hanging the sync.
  const rank = new Map(nodes.map((node) => [node.id, 0]));
  const ready = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const processed = [];
  while (ready.length) {
    const id = ready.shift();
    processed.push(id);
    for (const next of outgoing.get(id)) {
      rank.set(next, Math.max(rank.get(next), rank.get(id) + 1));
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) ready.push(next);
    }
  }
  if (processed.length < nodes.length) {
    const lastRank = Math.max(...nodes.map((node) => rank.get(node.id))) + 1;
    for (const node of nodes) {
      if (!processed.includes(node.id)) rank.set(node.id, lastRank);
    }
  }

  const columns = new Map();
  for (const node of nodes) {
    const id = rank.get(node.id);
    if (!columns.has(id)) columns.set(id, []);
    columns.get(id).push(node);
  }
  const columnRanks = [...columns.keys()].sort((a, b) => a - b);
  const heights = new Map(nodes.map((node) => [node.id, estimateNodeHeight(node)]));

  const place = () => {
    for (const rankId of columnRanks) {
      const column = columns.get(rankId);
      const total = column.reduce((sum, node) => sum + heights.get(node.id), 0)
        + ROW_GAP * Math.max(column.length - 1, 0);
      let top = -total / 2;
      for (const node of column) {
        node.position = { x: rankId * COLUMN_GAP, y: Math.round(top) };
        top += heights.get(node.id) + ROW_GAP;
      }
    }
  };

  // Initial order follows node declaration order, then a few barycenter passes
  // pull nodes toward the average vertical center of their neighbours to reduce
  // wire crossings.
  for (const rankId of columnRanks) {
    columns.get(rankId).sort((a, b) => originalOrder.get(a.id) - originalOrder.get(b.id));
  }
  place();
  for (let pass = 0; pass < 4; pass += 1) {
    for (const rankId of columnRanks) {
      const column = columns.get(rankId);
      if (column.length < 2) continue;
      const barycenter = new Map();
      for (const node of column) {
        const neighbors = [...incoming.get(node.id), ...outgoing.get(node.id)]
          .map((id) => byId.get(id))
          .filter(Boolean);
        if (!neighbors.length) {
          barycenter.set(node.id, node.position.y + heights.get(node.id) / 2);
          continue;
        }
        const center = neighbors.reduce(
          (sum, neighbor) => sum + neighbor.position.y + heights.get(neighbor.id) / 2,
          0,
        ) / neighbors.length;
        barycenter.set(node.id, center);
      }
      column.sort((a, b) => (barycenter.get(a.id) - barycenter.get(b.id))
        || (originalOrder.get(a.id) - originalOrder.get(b.id)));
      // Re-stack just this column during the ordering pass so the next column
      // sees updated centers.
      const total = column.reduce((sum, node) => sum + heights.get(node.id), 0)
        + ROW_GAP * Math.max(column.length - 1, 0);
      let top = -total / 2;
      for (const node of column) {
        node.position = { x: rankId * COLUMN_GAP, y: Math.round(top) };
        top += heights.get(node.id) + ROW_GAP;
      }
    }
  }
  return graph;
}
