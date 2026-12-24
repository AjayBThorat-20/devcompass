// src/core/graph/why.js
//
// FT-06: `devcompass why <package>` — how did this package get into the
// tree? Built on the dependency graph (AR-01).

const MAX_PATHS_PER_NODE = 10;
const MAX_DEPTH = 20; // guards against a malformed/cyclic lockfile

const EDGE_INDEX_CACHE = new WeakMap();

function buildGraphIndex(edges) {
  const forward = new Map();
  const reverse = new Map();
  for (const [from, to] of edges) {
    if (!forward.has(from)) forward.set(from, []);
    forward.get(from).push(to);
    if (!reverse.has(to)) reverse.set(to, []);
    reverse.get(to).push(from);
  }

  // Shortest hop count from 'root' so dead/unreachable targets exit in O(1)
  // and depth-limited search can prune branches beyond MAX_DEPTH.
  const distFromRoot = new Map([['root', 0]]);
  const queue = ['root'];
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    const d = distFromRoot.get(node);
    if (d >= MAX_DEPTH) continue;
    for (const child of forward.get(node) || []) {
      if (!distFromRoot.has(child)) {
        distFromRoot.set(child, d + 1);
        queue.push(child);
      }
    }
  }

  return { forward, reverse, distFromRoot };
}

function getGraphIndex(edges) {
  if (!Array.isArray(edges)) return buildGraphIndex([]);
  const cached = EDGE_INDEX_CACHE.get(edges);
  if (cached && cached.length === edges.length) return cached.index;
  const index = buildGraphIndex(edges);
  EDGE_INDEX_CACHE.set(edges, { length: edges.length, index });
  return index;
}

// Every path from 'root' to `targetId` (up to MAX_PATHS_PER_NODE, shortest first).
// Reverse-BFS prunes nodes that cannot reach `targetId` before walking forward.
function findPaths(edges, targetId) {
  const { forward, reverse, distFromRoot } = getGraphIndex(edges);
  if (!distFromRoot.has(targetId) || targetId === 'root') return [];

  const distToTarget = new Map([[targetId, 0]]);
  const revQueue = [targetId];
  for (let head = 0; head < revQueue.length; head++) {
    const node = revQueue[head];
    const d = distToTarget.get(node);
    for (const parent of reverse.get(node) || []) {
      const rootDist = distFromRoot.get(parent);
      if (rootDist === undefined || rootDist + d + 1 > MAX_DEPTH) continue;
      if (!distToTarget.has(parent)) {
        distToTarget.set(parent, d + 1);
        revQueue.push(parent);
      }
    }
  }

  if (!distToTarget.has('root')) return [];

  const paths = [];

  function walk(currentId, trail, visited) {
    if (paths.length >= MAX_PATHS_PER_NODE) return;
    if (trail.length > MAX_DEPTH + 1) return;

    if (currentId === targetId && trail.length > 1) {
      paths.push([...trail]);
      return;
    }

    const remainingBudget = MAX_DEPTH - (trail.length - 1);
    const next = (forward.get(currentId) || [])
      .filter(child => !visited.has(child) && distToTarget.has(child) && distToTarget.get(child) <= remainingBudget)
      .sort((a, b) => distToTarget.get(a) - distToTarget.get(b));

    for (const child of next) {
      if (paths.length >= MAX_PATHS_PER_NODE) return;
      visited.add(child);
      trail.push(child);
      walk(child, trail, visited);
      trail.pop();
      visited.delete(child);
    }
  }

  walk('root', ['root'], new Set(['root']));
  return paths;
}

/**
 * @param {{nodes: Map, edges: Array<[string,string]>}} graph
 * @param {string} packageName
 * @returns {Array<{node: object, paths: string[][], truncated: boolean}>} one entry per
 *   installed version of `packageName`, each with every path from root.
 */
function why(graph, packageName) {
  const matches = Array.from(graph.nodes.values()).filter(n => n.name === packageName);

  return matches.map(node => {
    const paths = findPaths(graph.edges, node.id);
    return {
      node,
      paths,
      truncated: paths.length >= MAX_PATHS_PER_NODE || paths.some(p => p.length > MAX_DEPTH)
    };
  });
}

module.exports = { why, findPaths, MAX_PATHS_PER_NODE };
