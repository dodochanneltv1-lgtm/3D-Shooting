import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const MAPS = {
  default: { file: './GLB/NewYork-Map.glb', scale: 1, fog: 360 },
  map1_glb: { file: './GLB/Map1.glb', scale: 0.1, fog: 280 }
};
const loader = new GLTFLoader();
const assetPromises = new Map();
const DESTRUCTION_CELL = 32;
const hiddenInstanceMatrix = new THREE.Matrix4().makeScale(0, 0, 0);

export function loadGLBMap(mapId) {
  const config = MAPS[mapId];
  if (!config) throw new Error(`Unknown GLB map: ${mapId}`);
  if (!assetPromises.has(mapId)) {
    const url = new URL(config.file, import.meta.url).href;
    assetPromises.set(mapId, loader.loadAsync(url).catch((error) => {
      assetPromises.delete(mapId);
      throw new Error(`Failed to load ${config.file}: ${error.message}`);
    }));
  }
  return assetPromises.get(mapId);
}

function nodeCategory(name) {
  if (name.startsWith('Tree')) return 'tree';
  if (name.startsWith('Forest')) return 'forest';
  if (name.startsWith('Grass')) return 'grass';
  if (name.startsWith('Rock')) return 'rock';
  if (/^(Tower|Ruin|Base|East|West|Quad|Central|Container|Watchtower)_/.test(name)) return 'structure';
  if (/^(?:North|South)_TrussBridge/.test(name) || name.startsWith('Viaduct_')) return 'structure';
  if (name.startsWith('NYC_') &&
      !/Avenues|Street_And_Park_Trees|Streetlights|Traffic|Overpass_Viaduct_Root/.test(name)) return 'structure';
  return '';
}

function shouldCollide(category, box, name) {
  const width = box.max.x - box.min.x;
  const depth = box.max.z - box.min.z;
  const height = box.max.y - box.min.y;
  if (category === 'tree' || category === 'rock') {
    return width > 0.25 && depth > 0.25 && height > 0.5;
  }
  if (category !== 'structure' || /Avenues|Street|Sidewalk|Road|Tree|Traffic|Light|Sign/.test(name)) return false;
  return Math.max(width, depth) > 0.35 && height > 0.08;
}

function cellKey(x, z) {
  return `${x},${z}`;
}

function stairGroupKey(name) {
  if (!/(?:stairs?|steps?)/i.test(name)) return null;
  return name.replace(/[_-]\d+$/, '');
}

function splitStairFlights(items) {
  const pending = new Set(items);
  const flights = [];
  while (pending.size) {
    const seed = pending.values().next().value;
    pending.delete(seed);
    const flight = [seed];
    for (let i = 0; i < flight.length; i++) {
      const center = flight[i].box.getCenter(new THREE.Vector3());
      for (const candidate of pending) {
        if (center.distanceToSquared(candidate.box.getCenter(new THREE.Vector3())) > 0.9 * 0.9) continue;
        pending.delete(candidate);
        flight.push(candidate);
      }
    }
    flights.push(flight);
  }
  return flights;
}

function createStairRamp(items) {
  const bounds = items.reduce((box, item) => box.union(item.box), new THREE.Box3());
  const size = bounds.getSize(new THREE.Vector3());
  const axis = size.x >= size.z ? 'x' : 'z';
  const low = axis === 'x' ? bounds.min.x : bounds.min.z;
  const high = axis === 'x' ? bounds.max.x : bounds.max.z;
  const endBand = Math.max(0.35, (high - low) * 0.18);
  let lowY = -Infinity, highY = -Infinity;
  for (const item of items) {
    const position = item.object.geometry.attributes.position;
    for (let i = 0; i < position.count; i++) {
      const point = new THREE.Vector3(position.getX(i), position.getY(i), position.getZ(i)).applyMatrix4(item.matrix);
      const along = axis === 'x' ? point.x : point.z;
      if (along <= low + endBand) lowY = Math.max(lowY, point.y);
      if (along >= high - endBand) highY = Math.max(highY, point.y);
    }
  }
  const dir = lowY > highY ? -1 : 1;
  const width = axis === 'x' ? size.z : size.x;
  return {
    x: axis === 'x' ? (dir > 0 ? low : high) : bounds.getCenter(new THREE.Vector3()).x,
    z: axis === 'z' ? (dir > 0 ? low : high) : bounds.getCenter(new THREE.Vector3()).z,
    axis,
    dir,
    width: Math.max(0.8, width + 0.35),
    length: Math.max(1, high - low),
    baseY: bounds.min.y,
    height: Math.max(0.5, bounds.max.y - bounds.min.y)
  };
}

function distanceToBox(point, box) {
  const x = Math.max(box.min.x - point.x, 0, point.x - box.max.x);
  const y = Math.max(box.min.y - point.y, 0, point.y - box.max.y);
  const z = Math.max(box.min.z - point.z, 0, point.z - box.max.z);
  return Math.hypot(x, y, z);
}

function terrainSampler(object, box) {
  const position = object.geometry.attributes.position;
  const columns = Math.round(Math.sqrt(position.count));
  if (columns < 2 || columns * columns !== position.count) {
    const index = object.geometry.index;
    const vertexCount = index ? index.count : position.count;
    const triangles = [];
    for (let i = 0; i + 2 < vertexCount; i += 3) {
      const point = (offset) => {
        const vertex = index ? index.getX(offset) : offset;
        return new THREE.Vector3(position.getX(vertex), position.getY(vertex), position.getZ(vertex))
          .applyMatrix4(object.matrixWorld);
      };
      const a = point(i), b = point(i + 1), c = point(i + 2);
      const area = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (Math.abs(area) > 1e-8) triangles.push({ a, b, c, area });
    }
    return triangles.length ? { box, triangles } : null;
  }
  const firstX = position.getX(0), firstZ = position.getZ(0);
  const columnX = position.getX(1), columnZ = position.getZ(1);
  const rowX = position.getX(columns), rowZ = position.getZ(columns);
  const columnAxis = Math.abs(columnX - firstX) >= Math.abs(columnZ - firstZ) ? 'x' : 'z';
  const rowAxis = columnAxis === 'x' ? 'z' : 'x';
  const axisValue = (x, z, axis) => axis === 'x' ? x : z;
  const columnStep = axisValue(columnX, columnZ, columnAxis) - axisValue(firstX, firstZ, columnAxis);
  const rowStep = axisValue(rowX, rowZ, rowAxis) - axisValue(firstX, firstZ, rowAxis);
  if (Math.abs(columnStep) < 1e-6 || Math.abs(rowStep) < 1e-6) return null;
  return {
    object, box, position, columns, rows: position.count / columns,
    firstX, firstZ, columnAxis, rowAxis, columnStep, rowStep,
    inverse: object.matrixWorld.clone().invert(),
    world: object.matrixWorld.clone()
  };
}

function sampleTerrain(tile, x, z) {
  if (tile.triangles) {
    let highest = null;
    for (const { a, b, c, area } of tile.triangles) {
      const u = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / area;
      const v = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / area;
      const w = 1 - u - v;
      if (u < -1e-5 || v < -1e-5 || w < -1e-5) continue;
      const height = u * a.y + v * b.y + w * c.y;
      if (highest === null || height > highest) highest = height;
    }
    return highest;
  }
  const local = new THREE.Vector3(x, 0, z).applyMatrix4(tile.inverse);
  const value = (axis) => axis === 'x' ? local.x : local.z;
  const firstColumn = tile.columnAxis === 'x' ? tile.firstX : tile.firstZ;
  const firstRow = tile.rowAxis === 'x' ? tile.firstX : tile.firstZ;
  const gx = (value(tile.columnAxis) - firstColumn) / tile.columnStep;
  const gz = (value(tile.rowAxis) - firstRow) / tile.rowStep;
  if (gx < -0.02 || gz < -0.02 || gx > tile.columns - 1 + 0.02 || gz > tile.rows - 1 + 0.02) return null;
  const x0 = Math.max(0, Math.min(tile.columns - 1, Math.floor(gx)));
  const z0 = Math.max(0, Math.min(tile.rows - 1, Math.floor(gz)));
  const x1 = Math.min(tile.columns - 1, x0 + 1), z1 = Math.min(tile.rows - 1, z0 + 1);
  const tx = Math.max(0, Math.min(1, gx - x0)), tz = Math.max(0, Math.min(1, gz - z0));
  const at = (col, row) => tile.position.getY(row * tile.columns + col);
  const a = at(x0, z0) * (1 - tx) + at(x1, z0) * tx;
  const b = at(x0, z1) * (1 - tx) + at(x1, z1) * tx;
  return new THREE.Vector3(local.x, a * (1 - tz) + b * tz, local.z).applyMatrix4(tile.world).y;
}

function buildWallCollision(item, colliders, windowOpenings) {
  const { object, box } = item;
  const size = box.getSize(new THREE.Vector3());
  const axis = size.x >= size.z ? 'x' : 'z';
  const normalAxis = axis === 'x' ? 'z' : 'x';
  const length = size[axis];
  const thickness = size[normalAxis];
  if (length < 0.8 || size.y < 0.8 || thickness < 0.04) return null;

  const columns = Math.max(2, Math.ceil(length / 0.4));
  const rows = Math.max(2, Math.ceil(size.y / 0.4));
  const cellWidth = length / columns;
  const cellHeight = size.y / rows;
  const solid = Array.from({ length: rows }, () => new Uint8Array(columns));
  const probe = new THREE.Mesh(object.geometry, object.material);
  probe.matrixAutoUpdate = false;
  probe.matrix.copy(item.matrix);
  probe.matrixWorld.copy(item.matrix);
  const raycaster = new THREE.Raycaster();
  raycaster.far = thickness + 0.2;
  const origin = new THREE.Vector3();
  const direction = new THREE.Vector3();
  const reverseOrigin = new THREE.Vector3();
  const reverseDirection = new THREE.Vector3();
  const wallMin = box.min[normalAxis], wallMax = box.max[normalAxis];
  for (let row = 0; row < rows; row++) {
    const y = box.min.y + (row + 0.5) * cellHeight;
    for (let column = 0; column < columns; column++) {
      const along = box.min[axis] + (column + 0.5) * cellWidth;
      origin.set(axis === 'x' ? along : wallMin - 0.08, y, axis === 'z' ? along : wallMin - 0.08);
      direction.set(0, 0, 0);
      direction[normalAxis] = 1;
      reverseOrigin.set(axis === 'x' ? along : wallMax + 0.08, y, axis === 'z' ? along : wallMax + 0.08);
      reverseDirection.set(0, 0, 0);
      reverseDirection[normalAxis] = -1;
      raycaster.set(origin, direction);
      const hit = raycaster.intersectObject(probe, false).length > 0;
      if (hit) {
        solid[row][column] = 1;
        continue;
      }
      raycaster.set(reverseOrigin, reverseDirection);
      solid[row][column] = raycaster.intersectObject(probe, false).length > 0 ? 1 : 0;
    }
  }

  if (!solid.some((row) => row.some(Boolean))) return null;
  const activeRuns = new Map();
  const wallColliders = [];
  const finishRun = (run) => {
    const axisMin = box.min[axis] + run.start * cellWidth;
    const axisMax = box.min[axis] + run.end * cellWidth;
    const minY = box.min.y + run.firstRow * cellHeight;
    const maxY = box.min.y + (run.lastRow + 1) * cellHeight;
    const collider = {
      minX: axis === 'x' ? axisMin : box.min.x - 0.03,
      maxX: axis === 'x' ? axisMax : box.max.x + 0.03,
      minY: minY - 0.02,
      maxY: maxY + 0.02,
      minZ: axis === 'z' ? axisMin : box.min.z - 0.03,
      maxZ: axis === 'z' ? axisMax : box.max.z + 0.03,
      mapDestructible: true,
      mapWall: true
    };
    wallColliders.push(collider);
    colliders.push(collider);
  };
  for (let row = 0; row < rows; row++) {
    const rowRuns = new Set();
    for (let column = 0; column < columns;) {
      if (!solid[row][column]) {
        column++;
        continue;
      }
      const start = column;
      while (column < columns && solid[row][column]) column++;
      const key = `${start}:${column}`;
      rowRuns.add(key);
      const run = activeRuns.get(key);
      if (run) run.lastRow = row;
      else activeRuns.set(key, { start, end: column, firstRow: row, lastRow: row });
    }
    for (const [key, run] of activeRuns) {
      if (rowRuns.has(key)) continue;
      finishRun(run);
      activeRuns.delete(key);
    }
  }
  for (const run of activeRuns.values()) finishRun(run);

  const seen = Array.from({ length: rows }, () => new Uint8Array(columns));
  const isSolid = (row, column) => row >= 0 && row < rows && column >= 0 && column < columns && solid[row][column] === 1;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      if (solid[row][column] || seen[row][column]) continue;
      const queue = [[row, column]];
      seen[row][column] = 1;
      let minRow = row, maxRow = row, minColumn = column, maxColumn = column;
      for (let cursor = 0; cursor < queue.length; cursor++) {
        const [r, c] = queue[cursor];
        minRow = Math.min(minRow, r); maxRow = Math.max(maxRow, r);
        minColumn = Math.min(minColumn, c); maxColumn = Math.max(maxColumn, c);
        for (const [nr, nc] of [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]]) {
          if (nr < 0 || nr >= rows || nc < 0 || nc >= columns || solid[nr][nc] || seen[nr][nc]) continue;
          seen[nr][nc] = 1;
          queue.push([nr, nc]);
        }
      }
      const openingWidth = (maxColumn - minColumn + 1) * cellWidth;
      const openingHeight = (maxRow - minRow + 1) * cellHeight;
      if (minRow === 0 || maxRow === rows - 1 || openingWidth < 0.8 || openingHeight < 0.9) continue;
      let framed = true;
      for (let c = minColumn; c <= maxColumn; c++) {
        if (!isSolid(minRow - 1, c) || !isSolid(maxRow + 1, c)) framed = false;
      }
      for (let r = minRow; r <= maxRow; r++) {
        if (!isSolid(r, minColumn - 1) || !isSolid(r, maxColumn + 1)) framed = false;
      }
      const sillY = box.min.y + minRow * cellHeight;
      const topY = box.min.y + (maxRow + 1) * cellHeight;
      if (!framed || sillY <= box.min.y + 0.45 || topY >= box.max.y - 0.25) continue;
      const lateralCenter = box.min[axis] + (minColumn + maxColumn + 1) * cellWidth / 2;
      windowOpenings.push({
        dir: axis,
        plane: (wallMin + wallMax) / 2,
        center: lateralCenter,
        width: openingWidth,
        thickness: thickness + 0.2,
        sillY,
        topY
      });
    }
  }
  return wallColliders;
}

function subtractBox(box, cut) {
  const minX = Math.max(box.minX, cut.minX), maxX = Math.min(box.maxX, cut.maxX);
  const minY = Math.max(box.minY, cut.minY), maxY = Math.min(box.maxY, cut.maxY);
  const minZ = Math.max(box.minZ, cut.minZ), maxZ = Math.min(box.maxZ, cut.maxZ);
  if (minX >= maxX || minY >= maxY || minZ >= maxZ) return [box];
  const pieces = [];
  const add = (a, b, c, d, e, f) => {
    if (a < b && c < d && e < f) pieces.push({ ...box, minX: a, maxX: b, minY: c, maxY: d, minZ: e, maxZ: f });
  };
  add(box.minX, minX, box.minY, box.maxY, box.minZ, box.maxZ);
  add(maxX, box.maxX, box.minY, box.maxY, box.minZ, box.maxZ);
  add(minX, maxX, box.minY, minY, box.minZ, box.maxZ);
  add(minX, maxX, maxY, box.maxY, box.minZ, box.maxZ);
  add(minX, maxX, minY, maxY, box.minZ, minZ);
  add(minX, maxX, minY, maxY, maxZ, box.maxZ);
  return pieces;
}

function getAttributeValue(attribute, index, component) {
  if (component === 0) return attribute.getX(index);
  if (component === 1) return attribute.getY(index);
  if (component === 2) return attribute.getZ(index);
  return attribute.getW(index);
}

function fractureMesh(item, position, radius, root) {
  let mesh = item.object;
  const sourceGeometry = mesh.geometry;
  if (!sourceGeometry.attributes.position || mesh.isSkinnedMesh || Array.isArray(mesh.material) ||
      Object.keys(sourceGeometry.morphAttributes).length ||
      sourceGeometry.groups.some((group) => group.materialIndex !== 0)) return null;
  if (item.instanceIndex >= 0) {
    const material = mesh.material;
    const instanceMatrix = item.matrix.clone();
    const fragmentSource = new THREE.Mesh(mesh.geometry, material);
    fragmentSource.matrixAutoUpdate = false;
    fragmentSource.matrix.copy(instanceMatrix);
    fragmentSource.userData.sharedMapAsset = true;
    fragmentSource.userData.generatedMapGeometry = true;
    root.add(fragmentSource);
    mesh.setMatrixAt(item.instanceIndex, hiddenInstanceMatrix);
    mesh.instanceMatrix.needsUpdate = true;
    item.object = fragmentSource;
    item.instanceIndex = -1;
    mesh = fragmentSource;
    root.updateMatrixWorld(true);
  }
  const source = mesh.geometry;
  const positionAttribute = source.attributes.position;

  const attributes = Object.entries(source.attributes).filter(([name]) => !name.startsWith('skin'));
  const vertexCount = source.index ? source.index.count : positionAttribute.count;
  const triangleCount = Math.floor(vertexCount / 3);
  const matrix = mesh.matrixWorld;
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix);
  const kept = new Map(attributes.map(([name, attribute]) => [name, { itemSize: attribute.itemSize, values: [] }]));
  const fragments = new Map();
  const cellSize = 1.4;
  const radiusSq = radius * radius;
  let removedTriangles = 0;
  let groupIndex = 0;
  const getVertexIndex = (offset) => source.index ? source.index.getX(offset) : offset;

  for (let triangle = 0; triangle < triangleCount; triangle++) {
    const start = triangle * 3;
    while (groupIndex + 1 < source.groups.length && start >= source.groups[groupIndex].start + source.groups[groupIndex].count) groupIndex++;
    const group = source.groups[groupIndex];
    if (group && (start < group.start || start >= group.start + group.count)) continue;
    const indices = [getVertexIndex(start), getVertexIndex(start + 1), getVertexIndex(start + 2)];
    const localPositions = indices.map((index) => new THREE.Vector3(
      positionAttribute.getX(index), positionAttribute.getY(index), positionAttribute.getZ(index)
    ));
    const worldPositions = localPositions.map((point) => point.applyMatrix4(matrix));
    const center = worldPositions[0].clone().add(worldPositions[1]).add(worldPositions[2]).multiplyScalar(1 / 3);
    const largestEdge = Math.max(
      worldPositions[0].distanceTo(worldPositions[1]),
      worldPositions[1].distanceTo(worldPositions[2]),
      worldPositions[2].distanceTo(worldPositions[0])
    );
    const remove = center.distanceToSquared(position) <= radiusSq + largestEdge * largestEdge * 0.12;
    if (remove) {
      const key = `${Math.floor(center.x / cellSize)},${Math.floor(center.y / cellSize)},${Math.floor(center.z / cellSize)}`;
      let shard = fragments.get(key);
      if (!shard) fragments.set(key, shard = { center: new THREE.Vector3(), count: 0, attributes: new Map(attributes.map(([name, attribute]) => [name, { itemSize: attribute.itemSize, values: [] }])) });
      for (let vertex = 0; vertex < 3; vertex++) {
        const index = indices[vertex];
        for (const [name, attribute] of attributes) {
          const output = shard.attributes.get(name).values;
          if (name === 'position') {
            output.push(worldPositions[vertex].x, worldPositions[vertex].y, worldPositions[vertex].z);
          } else if (name === 'normal') {
            const normal = new THREE.Vector3(attribute.getX(index), attribute.getY(index), attribute.getZ(index)).applyMatrix3(normalMatrix).normalize();
            output.push(normal.x, normal.y, normal.z);
          } else {
            for (let component = 0; component < attribute.itemSize; component++) {
              output.push(getAttributeValue(attribute, index, component));
            }
          }
        }
        shard.center.add(worldPositions[vertex]);
        shard.count++;
      }
      removedTriangles++;
    } else {
      for (const [name, attribute] of attributes) {
        const output = kept.get(name).values;
        for (const index of indices) {
          for (let component = 0; component < attribute.itemSize; component++) {
            output.push(getAttributeValue(attribute, index, component));
          }
        }
      }
    }
  }
  if (removedTriangles < 4) return null;

  const makeGeometry = (data, worldOrigin = null) => {
    const geometry = new THREE.BufferGeometry();
    for (const [name, attribute] of data) {
      const values = attribute.values;
      if (worldOrigin && name === 'position') {
        for (let i = 0; i < values.length; i += 3) {
          values[i] -= worldOrigin.x;
          values[i + 1] -= worldOrigin.y;
          values[i + 2] -= worldOrigin.z;
        }
      }
      geometry.setAttribute(name, new THREE.Float32BufferAttribute(values, attribute.itemSize));
    }
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
  };
  mesh.geometry = makeGeometry(kept);
  mesh.userData.generatedMapGeometry = true;
  const fullyRemoved = kept.get('position').values.length === 0;
  if (fullyRemoved) mesh.visible = false;

  const debris = [];
  for (const shard of fragments.values()) {
    shard.center.multiplyScalar(1 / shard.count);
    const geometry = makeGeometry(shard.attributes, shard.center);
    const shardMesh = new THREE.Mesh(geometry, mesh.material);
    shardMesh.position.copy(shard.center);
    shardMesh.castShadow = true;
    shardMesh.receiveShadow = true;
    shardMesh.userData.sharedMapAsset = true;
    shardMesh.userData.generatedMapFragment = true;
    root.add(shardMesh);
    const direction = shard.center.clone().sub(position);
    if (direction.lengthSq() < 0.01) direction.set(Math.random() - 0.5, 0.35, Math.random() - 0.5);
    direction.normalize().multiplyScalar(3 + Math.random() * 5);
    direction.y += 1.5 + Math.random() * 2.5;
    debris.push({ mesh: shardMesh, velocity: direction, radius: Math.max(0.08, geometry.boundingSphere.radius * 0.45) });
  }
  return { removedTriangles, debris, fullyRemoved };
}

function makeBarrier(root, colliders, x, z, width, depth, material, height) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, height, depth), material);
  mesh.position.set(x, height / 2, z);
  mesh.receiveShadow = true;
  root.add(mesh);
  colliders.push({
    minX: x - width / 2, maxX: x + width / 2,
    minY: 0, maxY: height,
    minZ: z - depth / 2, maxZ: z + depth / 2,
    mapBoundary: true
  });
}

export function buildGLBMap(mapId, root, gltf, ctx = {}) {
  const config = MAPS[mapId];
  if (!config) throw new Error(`Unknown GLB map: ${mapId}`);
  const {
    colliders = [], navNodes = [], spawnPoints = { red: [], blue: [] },
    supplyPoints = [], brSpawnPoints = [], regions = [], stairRamps = [],
    flickeringLights = [], mapLights = [], windowOpenings = []
  } = ctx;
  colliders.length = 0;
  navNodes.length = 0;
  spawnPoints.red.length = 0;
  spawnPoints.blue.length = 0;
  supplyPoints.length = 0;
  brSpawnPoints.length = 0;
  regions.length = 0;
  stairRamps.length = 0;
  flickeringLights.length = 0;
  mapLights.length = 0;
  windowOpenings.length = 0;

  const mapScene = gltf.scene.clone(true);
  mapScene.updateMatrixWorld(true);
  const sourceBounds = new THREE.Box3().setFromObject(mapScene);
  if (sourceBounds.isEmpty()) throw new Error(`GLB map ${mapId} contains no renderable geometry`);
  const centerX = (sourceBounds.min.x + sourceBounds.max.x) / 2;
  const centerZ = (sourceBounds.min.z + sourceBounds.max.z) / 2;
  mapScene.scale.setScalar(config.scale);
  mapScene.position.set(-centerX * config.scale, -sourceBounds.min.y * config.scale, -centerZ * config.scale);
  root.add(mapScene);
  root.updateMatrixWorld(true);

  let bounds = {
    minX: (sourceBounds.min.x - centerX) * config.scale,
    maxX: (sourceBounds.max.x - centerX) * config.scale,
    minZ: (sourceBounds.min.z - centerZ) * config.scale,
    maxZ: (sourceBounds.max.z - centerZ) * config.scale
  };
  const terrainMeshes = [];
  const meshes = [];
  const authoredSpawns = { red: [], blue: [] };
  const animatedNames = new Set();
  for (const clip of gltf.animations || []) {
    for (const track of clip.tracks) animatedNames.add(track.name.split('.')[0]);
  }
  mapScene.traverse((object) => {
    const spawnMatch = object.name.match(/^Spawn_(Red|Blue)_\d+$/);
    if (spawnMatch) {
      const position = object.getWorldPosition(new THREE.Vector3());
      authoredSpawns[spawnMatch[1].toLowerCase()].push(position);
    }
    if (!object.isMesh) return;
    object.userData.sharedMapAsset = true;
    object.castShadow = false;
    object.receiveShadow = true;
    if (object.name === 'Terrain_Collider') {
      object.visible = false;
      return;
    }
    if (object.name.startsWith('Terrain_') || object.name.startsWith('Chunk_')) {
      terrainMeshes.push(object);
    }
    if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
    const localBox = object.geometry.boundingBox.clone();
    const worldBox = localBox.applyMatrix4(object.matrixWorld);
    const category = nodeCategory(object.name);
    meshes.push({
      object,
      box: worldBox,
      matrix: object.matrixWorld.clone(),
      category,
      animated: animatedNames.has(object.name)
    });
  });
  const half = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ) / 2;

  const stairGroups = new Map();
  for (const item of meshes) {
    const key = stairGroupKey(item.object.name);
    if (!key) continue;
    let group = stairGroups.get(key);
    if (!group) stairGroups.set(key, group = []);
    group.push(item);
  }
  for (const items of stairGroups.values()) {
    for (const flight of splitStairFlights(items)) {
      const ramp = createStairRamp(flight);
      stairRamps.push(ramp);
      for (const item of flight) item.stairRamp = ramp;
    }
  }

  const instanceGroups = new Map();
  for (const item of meshes) {
    const { object, category } = item;
    if (item.animated || !category) continue;
    const mats = Array.isArray(object.material) ? object.material : [object.material];
    const key = `${object.geometry.uuid}|${mats.map((mat) => mat.uuid).join(',')}|${category}`;
    let group = instanceGroups.get(key);
    if (!group) {
      group = { geometry: object.geometry, material: object.material, category, items: [] };
      instanceGroups.set(key, group);
    }
    group.items.push(item);
  }

  const destructibleItems = [];
  for (const group of instanceGroups.values()) {
    if (group.items.length < 2) continue;
    const instanced = new THREE.InstancedMesh(group.geometry, group.material, group.items.length);
    instanced.userData.sharedMapAsset = true;
    instanced.userData.mapCategory = group.category;
    instanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.items.forEach((item, index) => {
      instanced.setMatrixAt(index, item.matrix);
      const { object, box, category } = item;
      const center = box.getCenter(new THREE.Vector3());
      const radius = Math.max(0.35, Math.min(20, box.getSize(new THREE.Vector3()).length() / 2));
      item.destruction = { center, radius, category, box, matrix: item.matrix, object: instanced, instanceIndex: index };
      destructibleItems.push(item.destruction);
      object.parent?.remove(object);
    });
    instanced.instanceMatrix.needsUpdate = true;
    instanced.computeBoundingSphere();
    root.add(instanced);
  }

  for (const item of meshes) {
    const { object, box, category } = item;
    if (!category || item.animated) continue;
    const instanceGroup = instanceGroups.get(`${object.geometry.uuid}|${(Array.isArray(object.material) ? object.material : [object.material]).map((mat) => mat.uuid).join(',')}|${category}`);
    if (instanceGroup?.items.length > 1) continue;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(0.35, Math.min(20, box.getSize(new THREE.Vector3()).length() / 2));
    item.destruction = { center, radius, category, box, matrix: item.matrix, object, instanceIndex: -1 };
    destructibleItems.push(item.destruction);
  }

  for (const item of meshes) {
    if (!item.stairRamp && !shouldCollide(item.category, item.box, item.object.name)) continue;
    if (/_Wall_[ENSW]$/.test(item.object.name)) {
      const wallColliders = buildWallCollision(item, colliders, windowOpenings);
      if (wallColliders) {
        if (item.destruction) item.destruction.colliders = wallColliders;
        continue;
      }
    }
    const { min, max } = item.box;
    const centerX = (min.x + max.x) / 2, centerZ = (min.z + max.z) / 2;
    const halfWidth = Math.max(0.1, (max.x - min.x) / 2);
    const halfDepth = Math.max(0.1, (max.z - min.z) / 2);
    const collider = {
      minX: centerX - halfWidth, maxX: centerX + halfWidth, minY: min.y, maxY: max.y,
      minZ: centerZ - halfDepth, maxZ: centerZ + halfDepth, mapDestructible: !!item.category,
      mapVegetation: item.category === 'tree',
      stairRamp: item.stairRamp || null
    };
    colliders.push(collider);
    if (item.destruction) item.destruction.colliders = [collider];
  }

  const destructionGrid = new Map();
  for (const item of destructibleItems) {
    const min = item.box.min, max = item.box.max;
    for (let x = Math.floor(min.x / DESTRUCTION_CELL); x <= Math.floor(max.x / DESTRUCTION_CELL); x++) {
      for (let z = Math.floor(min.z / DESTRUCTION_CELL); z <= Math.floor(max.z / DESTRUCTION_CELL); z++) {
        const key = cellKey(x, z);
        let cell = destructionGrid.get(key);
        if (!cell) {
          cell = [];
          destructionGrid.set(key, cell);
        }
        cell.push(item);
      }
    }
  }

  const wallMaterial = new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.86 });
  const thickness = 2;
  const barrierHeight = Math.max(16, (sourceBounds.max.y - sourceBounds.min.y) * config.scale + 8);
  makeBarrier(root, colliders, bounds.minX - thickness / 2, 0,
    thickness, bounds.maxZ - bounds.minZ + thickness * 2, wallMaterial, barrierHeight);
  makeBarrier(root, colliders, bounds.maxX + thickness / 2, 0,
    thickness, bounds.maxZ - bounds.minZ + thickness * 2, wallMaterial, barrierHeight);
  makeBarrier(root, colliders, 0, bounds.minZ - thickness / 2,
    bounds.maxX - bounds.minX, thickness, wallMaterial, barrierHeight);
  makeBarrier(root, colliders, 0, bounds.maxZ + thickness / 2,
    bounds.maxX - bounds.minX, thickness, wallMaterial, barrierHeight);

  const skyMaterial = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x69a9e8) },
      midColor: { value: new THREE.Color(0xb9d7ed) },
      horizonColor: { value: new THREE.Color(0xdcc9a5) },
      sunDir: { value: new THREE.Vector3(0.55, 0.35, 0.4).normalize() }
    },
    vertexShader: 'varying vec3 vDir; void main(){ vDir=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }',
    fragmentShader: 'uniform vec3 topColor,midColor,horizonColor,sunDir; varying vec3 vDir; void main(){ vec3 d=normalize(vDir); float h=clamp(d.y,0.0,1.0); vec3 c=mix(horizonColor,midColor,smoothstep(0.0,0.25,h)); c=mix(c,topColor,smoothstep(0.25,0.85,h)); float sd=max(dot(d,sunDir),0.0); c+=vec3(1.0,0.78,0.5)*pow(sd,24.0)*0.55+vec3(1.0,0.92,0.8)*smoothstep(0.996,0.9995,sd)*1.4; gl_FragColor=vec4(c,1.0); }'
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(350, 24, 16), skyMaterial);
  sky.frustumCulled = false;
  root.add(sky);
  const hemiRef = new THREE.HemisphereLight(0xe4f1ff, 0x75654b, 0.95);
  root.add(hemiRef);
  const sunRef = new THREE.DirectionalLight(0xfff1d2, 1.7);
  sunRef.position.set(half * 0.6, Math.max(100, half * 0.7), half * 0.5);
  sunRef.castShadow = true;
  sunRef.shadow.mapSize.set(1024, 1024);
  root.add(sunRef);
  const dustPositions = new Float32Array(500 * 3);
  for (let i = 0; i < 500; i++) {
    dustPositions[i * 3] = bounds.minX + Math.random() * (bounds.maxX - bounds.minX);
    dustPositions[i * 3 + 1] = 0.5 + Math.random() * 18;
    dustPositions[i * 3 + 2] = bounds.minZ + Math.random() * (bounds.maxZ - bounds.minZ);
  }
  const dustGeometry = new THREE.BufferGeometry();
  dustGeometry.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
  const dustMesh = new THREE.Points(dustGeometry, new THREE.PointsMaterial({
    color: 0xcbb58e, size: 0.16, transparent: true, opacity: 0.24, depthWrite: false
  }));
  dustMesh.userData.sharedMapAsset = false;
  root.add(dustMesh);

  const terrainGrid = new Map();
  for (const object of terrainMeshes) {
    const box = new THREE.Box3().setFromObject(object);
    const tile = terrainSampler(object, box);
    if (!tile) continue;
    for (let x = Math.floor(box.min.x / DESTRUCTION_CELL); x <= Math.floor(box.max.x / DESTRUCTION_CELL); x++) {
      for (let z = Math.floor(box.min.z / DESTRUCTION_CELL); z <= Math.floor(box.max.z / DESTRUCTION_CELL); z++) {
        const key = cellKey(x, z);
        let cell = terrainGrid.get(key);
        if (!cell) terrainGrid.set(key, cell = []);
        cell.push(tile);
      }
    }
  }
  const heightAt = (x, z) => {
    const candidates = terrainGrid.get(cellKey(Math.floor(x / DESTRUCTION_CELL), Math.floor(z / DESTRUCTION_CELL))) || [];
    let height = 0;
    for (const tile of candidates) {
      if (x < tile.box.min.x || x > tile.box.max.x || z < tile.box.min.z || z > tile.box.max.z) continue;
      const sample = sampleTerrain(tile, x, z);
      if (sample !== null) height = Math.max(height, sample);
    }
    return height;
  };

  const navSpacing = 24;
  const navStartX = bounds.minX + 8, navStartZ = bounds.minZ + 8;
  const navCols = Math.max(2, Math.floor((bounds.maxX - navStartX - 8) / navSpacing) + 1);
  const navRows = Math.max(2, Math.floor((bounds.maxZ - navStartZ - 8) / navSpacing) + 1);
  const navGrid = Array.from({ length: navCols }, () => Array(navRows).fill(-1));
  const nearbyColliders = new Map();
  for (const box of colliders) {
    const x0 = Math.floor(box.minX / DESTRUCTION_CELL), x1 = Math.floor(box.maxX / DESTRUCTION_CELL);
    const z0 = Math.floor(box.minZ / DESTRUCTION_CELL), z1 = Math.floor(box.maxZ / DESTRUCTION_CELL);
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const key = cellKey(x, z);
      let cell = nearbyColliders.get(key);
      if (!cell) {
        cell = [];
        nearbyColliders.set(key, cell);
      }
      cell.push(box);
    }
  }
  const navIsClear = (x, y, z) => {
    const cell = nearbyColliders.get(cellKey(Math.floor(x / DESTRUCTION_CELL), Math.floor(z / DESTRUCTION_CELL))) || [];
    return !cell.some((box) => !box.mapVegetation && !box.stairRamp && box.maxY > y + 0.1 && box.minY < y + 1.7 &&
      x + 0.45 > box.minX && x - 0.45 < box.maxX && z + 0.45 > box.minZ && z - 0.45 < box.maxZ);
  };
  for (let ix = 0; ix < navCols; ix++) {
    const x = navStartX + ix * navSpacing;
    for (let iz = 0; iz < navRows; iz++) {
      const z = navStartZ + iz * navSpacing;
      const y = heightAt(x, z);
      if (!navIsClear(x, y, z)) continue;
      navGrid[ix][iz] = navNodes.length;
      navNodes.push({ pos: new THREE.Vector3(x, y, z), neighbors: [], isHigh: false });
    }
  }
  for (let ix = 0; ix < navCols; ix++) {
    for (let iz = 0; iz < navRows; iz++) {
      const index = navGrid[ix][iz];
      if (index < 0) continue;
      for (const [nx, nz] of [[ix + 1, iz], [ix, iz + 1]]) {
        const neighbor = navGrid[nx]?.[nz];
        if (neighbor < 0 || neighbor === undefined) continue;
        const a = navNodes[index].pos, b = navNodes[neighbor].pos;
        let edgeClear = true;
        for (const t of [0.25, 0.5, 0.75]) {
          if (!navIsClear(a.x + (b.x - a.x) * t, Math.max(a.y, b.y), a.z + (b.z - a.z) * t)) {
            edgeClear = false;
            break;
          }
        }
        if (!edgeClear) continue;
        navNodes[index].neighbors.push(neighbor);
        navNodes[neighbor].neighbors.push(index);
      }
    }
  }
  const isSpawnClear = (x, z) => {
    const y = heightAt(x, z);
    if (mapId === 'map1_glb' && y > 8) return null;
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
      if (Math.abs(heightAt(x + dx, z + dz) - y) > (mapId === 'map1_glb' ? 0.7 : 0.9)) return null;
    }
    if (mapId === 'map1_glb') {
      for (const [dx, dz, limit] of [[4, 0, 1.4], [-4, 0, 1.4], [0, 4, 1.4], [0, -4, 1.4],
        [7, 0, 2.8], [-7, 0, 2.8], [0, 7, 2.8], [0, -7, 2.8]]) {
        if (Math.abs(heightAt(x + dx, z + dz) - y) > limit) return null;
      }
    }
    const minCellX = Math.floor((x - 1.25) / DESTRUCTION_CELL), maxCellX = Math.floor((x + 1.25) / DESTRUCTION_CELL);
    const minCellZ = Math.floor((z - 1.25) / DESTRUCTION_CELL), maxCellZ = Math.floor((z + 1.25) / DESTRUCTION_CELL);
    let blocked = false;
    for (let cx = minCellX; cx <= maxCellX && !blocked; cx++) {
      for (let cz = minCellZ; cz <= maxCellZ && !blocked; cz++) {
        const cell = nearbyColliders.get(cellKey(cx, cz)) || [];
        blocked = cell.some((box) => !box.stairRamp && box.maxY > y + 0.1 && box.minY < y + 1.8 &&
          x + 1.25 > box.minX && x - 1.25 < box.maxX && z + 1.25 > box.minZ && z - 1.25 < box.maxZ);
      }
    }
    return blocked ? null : new THREE.Vector3(x, y, z);
  };
  for (const team of ['red', 'blue']) {
    for (const candidate of authoredSpawns[team]) {
      const point = isSpawnClear(candidate.x, candidate.z);
      if (point) spawnPoints[team].push(point);
    }
  }
  const makeSpawnLine = (team, x) => {
    const points = [];
    const zRange = bounds.maxZ - bounds.minZ;
    for (let i = 0; i < 10; i++) {
      const z = bounds.minZ + zRange * (i + 0.5) / 10;
      let point = null;
      for (let attempt = 0; attempt < 18 && !point; attempt++) {
        const px = x + (Math.random() - 0.5) * 10;
        const pz = z + (Math.random() - 0.5) * 12;
        point = isSpawnClear(px, pz);
      }
      if (point) points.push(point);
    }
    spawnPoints[team] = points;
  };
  if (!spawnPoints.red.length) makeSpawnLine('red', bounds.minX + (bounds.maxX - bounds.minX) * 0.12);
  if (!spawnPoints.blue.length) makeSpawnLine('blue', bounds.maxX - (bounds.maxX - bounds.minX) * 0.12);
  const findFallbackSpawn = (team) => {
    const red = team === 'red';
    const teamMinX = red ? bounds.minX + (bounds.maxX - bounds.minX) * 0.06 : (bounds.minX + bounds.maxX) / 2;
    const teamMaxX = red ? (bounds.minX + bounds.maxX) / 2 : bounds.maxX - (bounds.maxX - bounds.minX) * 0.06;
    for (let i = 0; i < 900; i++) {
      const x = teamMinX + Math.random() * Math.max(1, teamMaxX - teamMinX);
      const z = bounds.minZ + 6 + Math.random() * Math.max(1, bounds.maxZ - bounds.minZ - 12);
      const point = isSpawnClear(x, z);
      if (point) return point;
    }
    throw new Error(`Could not find a safe ${team} spawn on ${mapId}`);
  };
  if (!spawnPoints.red.length) spawnPoints.red.push(findFallbackSpawn('red'));
  if (!spawnPoints.blue.length) spawnPoints.blue.push(findFallbackSpawn('blue'));
  if (!navNodes.length) {
    navNodes.push(
      { pos: spawnPoints.red[0].clone(), neighbors: [1], isHigh: false },
      { pos: spawnPoints.blue[0].clone(), neighbors: [0], isHigh: false }
    );
  }
  const midX = (bounds.minX + bounds.maxX) / 2, midZ = (bounds.minZ + bounds.maxZ) / 2;
  for (const [dx, dz, type] of [[-25, -18, 'medkit'], [25, 18, 'armor'], [-48, 0, 'ammo'], [48, 0, 'ammo'], [0, -42, 'ammo'], [0, 42, 'ammo']]) {
    const x = Math.max(bounds.minX + 5, Math.min(bounds.maxX - 5, midX + dx));
    const z = Math.max(bounds.minZ + 5, Math.min(bounds.maxZ - 5, midZ + dz));
    let position = null;
    for (let attempt = 0; attempt < 12 && !position; attempt++) {
      position = isSpawnClear(x + (Math.random() - 0.5) * 14, z + (Math.random() - 0.5) * 14);
    }
    if (position) supplyPoints.push({ type, pos: position });
  }

  return {
    mapHalf: half + 8,
    bounds,
    heightAt,
    isSpawnClear,
    fog: Math.min(config.fog, 260),
    dustMesh,
    skyMesh: sky,
    envTex: null,
    sunRef,
    hemiRef,
    applyExplosion(position, radius) {
      const destroyed = new Set();
      const visited = new Set();
      const cells = Math.ceil(radius / DESTRUCTION_CELL) + 1;
      const cx = Math.floor(position.x / DESTRUCTION_CELL), cz = Math.floor(position.z / DESTRUCTION_CELL);
      let collisionChanged = false, structuralHits = 0;
      for (let x = cx - cells; x <= cx + cells; x++) {
        for (let z = cz - cells; z <= cz + cells; z++) {
          for (const item of destructionGrid.get(cellKey(x, z)) || []) {
            if (visited.has(item) || item.destroyed) continue;
            visited.add(item);
            if (distanceToBox(position, item.box) > radius) continue;
            const size = item.box.getSize(new THREE.Vector3());
            if (item.category === 'structure' && Math.max(size.x, size.y, size.z) > 3) {
              if (structuralHits >= 8) continue;
              const localRadius = Math.min(1.8, Math.max(0.65, radius * 0.13));
              const fracture = fractureMesh(item, position, localRadius, root);
              if (!fracture) continue;
              structuralHits++;
              ctx.registerMapDebris?.(fracture.debris);
              if (fracture.fullyRemoved) {
                item.destroyed = true;
                for (const collider of item.colliders || []) destroyed.add(collider);
                collisionChanged = collisionChanged || !!item.colliders?.length;
                continue;
              }
              const cut = {
                minX: position.x - localRadius, maxX: position.x + localRadius,
                minY: position.y - localRadius, maxY: position.y + localRadius,
                minZ: position.z - localRadius, maxZ: position.z + localRadius
              };
              if (item.colliders?.length) {
                const current = item.colliders;
                item.colliders = current.flatMap((box) => subtractBox(box, cut));
                for (let i = colliders.length - 1; i >= 0; i--) {
                  if (current.includes(colliders[i])) colliders.splice(i, 1);
                }
                colliders.push(...item.colliders);
                collisionChanged = true;
              }
              continue;
            }
            item.destroyed = true;
            if (item.instanceIndex >= 0) {
              item.object.setMatrixAt(item.instanceIndex, hiddenInstanceMatrix);
              item.object.instanceMatrix.needsUpdate = true;
            } else {
              item.object.visible = false;
            }
            if (item.colliders?.length) {
              for (const collider of item.colliders) {
                collider.destroyed = true;
                destroyed.add(collider);
              }
              collisionChanged = true;
            }
          }
        }
      }
      if (destroyed.size || collisionChanged) {
        for (let i = colliders.length - 1; i >= 0; i--) {
          if (destroyed.has(colliders[i])) colliders.splice(i, 1);
        }
        ctx.rebuildColliderGrid?.();
      }
      return destroyed.size;
    }
  };
}
