// Shared zero-dependency incremental state diff/patch engine (Node ESM + Browser ESM).
// Patch directive sentinel keys always start with '$' and never collide with app state keys:
//   { $d: 1 }                              -> delete key from parent object
//   { $r: value }                          -> replace value wholesale (clones value)
//   { $ap: items[] }                       -> append items to end of non-keyed array
//   { $sap: suffix }                       -> append suffix to string
//   { $k: keyField, $u?, $a?, $rm?, $ord? } -> keyed array delta patch

export const NO_CHANGE = Symbol('NO_CHANGE');

export const DEFAULT_KEYED_ARRAY_RULES = [
  { match: /^telemetry\.[^.]+\.gpus$/, key: 'index' },
  { match: /^telemetry\.[^.]+\.gpus\.[^.]+\.processes$/, key: 'pid' },
  { match: /^telemetry\.[^.]+\.disks$/, key: 'mount' },
  { match: /^telemetry\.[^.]+\.panes$/, key: 'paneKey' },
  { match: /^alerts$/, key: 'id' },
  { match: /^handledAlerts$/, key: 'id' },
  { match: /^config\.servers$/, key: 'host' },
  { match: /^config\.pinnedPanes$/, key: 'paneKey' },
  { match: /^queryStatus\.[^.]+\.trace$/, key: 'id' },
  { match: /^assistant\.sessions$/, key: 'id' },
  { match: /^assistant\.sessions\.[^.]+\.messages$/, key: 'id' },
];

export function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isPatchDirective(val) {
  if (!isPlainObject(val)) return false;
  return '$d' in val || '$r' in val || '$ap' in val || '$sap' in val || '$k' in val;
}

function cloneValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(cloneValue);
  if (isPlainObject(val)) {
    const out = {};
    for (const k of Object.keys(val)) {
      out[k] = cloneValue(val[k]);
    }
    return out;
  }
  return structuredClone(val);
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    const k = ka[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function resolveArrayKeyField(pathStr, rules) {
  if (!pathStr || !Array.isArray(rules)) return null;
  for (let i = 0; i < rules.length; i += 1) {
    if (rules[i].match.test(pathStr)) return rules[i].key;
  }
  return null;
}

function canUseKeyedDiff(arr, keyField) {
  const seen = new Set();
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (!isPlainObject(item)) return false;
    const rawKey = item[keyField];
    if (rawKey === undefined || rawKey === null || rawKey === '') return false;
    const strKey = String(rawKey);
    if (seen.has(strKey)) return false;
    seen.add(strKey);
  }
  return true;
}

function diffKeyedArrays(prev, next, keyField, pathStr, rules) {
  if (!canUseKeyedDiff(prev, keyField) || !canUseKeyedDiff(next, keyField)) {
    return null;
  }

  const prevMap = new Map();
  const prevOrder = [];
  for (let i = 0; i < prev.length; i += 1) {
    const k = String(prev[i][keyField]);
    prevMap.set(k, prev[i]);
    prevOrder.push(k);
  }

  const nextMap = new Map();
  const nextOrder = [];
  for (let i = 0; i < next.length; i += 1) {
    const k = String(next[i][keyField]);
    nextMap.set(k, next[i]);
    nextOrder.push(k);
  }

  const updates = {};
  let updateCount = 0;
  const added = [];
  const removed = [];

  for (let i = 0; i < prevOrder.length; i += 1) {
    const k = prevOrder[i];
    if (!nextMap.has(k)) {
      removed.push(prevMap.get(k)[keyField]);
    }
  }

  for (let i = 0; i < nextOrder.length; i += 1) {
    const k = nextOrder[i];
    const nextItem = nextMap.get(k);
    if (!prevMap.has(k)) {
      added.push(cloneValue(nextItem));
    } else {
      const itemDiff = diffValues(prevMap.get(k), nextItem, `${pathStr}.${k}`, rules);
      if (itemDiff !== NO_CHANGE) {
        updates[k] = itemDiff;
        updateCount += 1;
      }
    }
  }

  // Compute natural order after removing `$rm` and appending `$a`
  const removedSet = new Set(removed.map((v) => String(v)));
  const naturalOrder = prevOrder.filter((k) => !removedSet.has(k));
  for (let i = 0; i < added.length; i += 1) {
    naturalOrder.push(String(added[i][keyField]));
  }

  let orderChanged = naturalOrder.length !== nextOrder.length;
  if (!orderChanged) {
    for (let i = 0; i < nextOrder.length; i += 1) {
      if (naturalOrder[i] !== nextOrder[i]) {
        orderChanged = true;
        break;
      }
    }
  }

  if (updateCount === 0 && added.length === 0 && removed.length === 0 && !orderChanged) {
    return NO_CHANGE;
  }

  const patch = { $k: keyField };
  if (updateCount > 0) patch.$u = updates;
  if (added.length > 0) patch.$a = added;
  if (removed.length > 0) patch.$rm = removed;
  if (orderChanged) patch.$ord = next.map((item) => item[keyField]);

  // Safety guarantee: never send a keyed patch that is larger than wholesale replacement
  if (JSON.stringify(patch).length >= JSON.stringify(next).length) {
    return cloneValue(next);
  }

  return patch;
}

function diffArrays(prev, next, pathStr, rules) {
  if (prev.length === 0 && next.length === 0) return NO_CHANGE;
  if (deepEqual(prev, next)) return NO_CHANGE;

  const keyField = resolveArrayKeyField(pathStr, rules);
  if (keyField && prev.length > 0 && next.length > 0) {
    const keyed = diffKeyedArrays(prev, next, keyField, pathStr, rules);
    if (keyed !== null) return keyed;
  }

  // Non-keyed prefix append optimization (e.g. log/tool step arrays)
  if (prev.length > 0 && next.length > prev.length) {
    let isPrefix = true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!deepEqual(prev[i], next[i])) {
        isPrefix = false;
        break;
      }
    }
    if (isPrefix) {
      return { $ap: next.slice(prev.length).map(cloneValue) };
    }
  }

  return cloneValue(next);
}

function diffValues(prev, next, pathStr, rules) {
  if (Object.is(prev, next)) return NO_CHANGE;

  if (typeof prev === 'string' && typeof next === 'string') {
    if (prev.length >= 64 && next.length > prev.length && next.startsWith(prev)) {
      const suffix = next.slice(prev.length);
      if (suffix.length + 12 < next.length) {
        return { $sap: suffix };
      }
    }
    return next;
  }

  if (Array.isArray(prev) && Array.isArray(next)) {
    return diffArrays(prev, next, pathStr, rules);
  }

  if (isPlainObject(prev) && isPlainObject(next)) {
    const patch = {};
    let changed = false;

    for (const k of Object.keys(prev)) {
      if (!Object.prototype.hasOwnProperty.call(next, k)) {
        patch[k] = { $d: 1 };
        changed = true;
      }
    }

    for (const k of Object.keys(next)) {
      const nextVal = next[k];
      if (!Object.prototype.hasOwnProperty.call(prev, k)) {
        patch[k] = isPatchDirective(nextVal) ? { $r: cloneValue(nextVal) } : cloneValue(nextVal);
        changed = true;
        continue;
      }
      const childPath = pathStr ? `${pathStr}.${k}` : k;
      const childDiff = diffValues(prev[k], nextVal, childPath, rules);
      if (childDiff !== NO_CHANGE) {
        patch[k] = childDiff;
        changed = true;
      }
    }

    return changed ? patch : NO_CHANGE;
  }

  // Type changed (e.g. null -> object, array -> object, primitive -> object, object -> primitive)
  if (isPlainObject(next)) {
    return { $r: cloneValue(next) };
  }
  return cloneValue(next);
}

/**
 * Compute a minimal structural patch from `prev` to `next`.
 * Returns `NO_CHANGE` if nothing changed (ignoring `ignoreTopKeys`).
 */
export function computeStatePatch(prev, next, options = {}) {
  const rules = options.keyedArrayRules || DEFAULT_KEYED_ARRAY_RULES;
  const ignoreTop = new Set(Array.isArray(options.ignoreTopKeys) ? options.ignoreTopKeys : []);

  if (!isPlainObject(prev) || !isPlainObject(next)) {
    return diffValues(prev, next, '', rules);
  }

  const patch = {};
  let changed = false;

  for (const k of Object.keys(prev)) {
    if (ignoreTop.has(k)) continue;
    if (!Object.prototype.hasOwnProperty.call(next, k)) {
      patch[k] = { $d: 1 };
      changed = true;
    }
  }

  for (const k of Object.keys(next)) {
    if (ignoreTop.has(k)) continue;
    const nextVal = next[k];
    if (!Object.prototype.hasOwnProperty.call(prev, k)) {
      patch[k] = isPatchDirective(nextVal) ? { $r: cloneValue(nextVal) } : cloneValue(nextVal);
      changed = true;
      continue;
    }
    const childDiff = diffValues(prev[k], nextVal, k, rules);
    if (childDiff !== NO_CHANGE) {
      patch[k] = childDiff;
      changed = true;
    }
  }

  return changed ? patch : NO_CHANGE;
}

function applyKeyedArrayPatch(baseArr, patch) {
  const keyField = patch.$k;
  const src = Array.isArray(baseArr) ? baseArr : [];
  const removedSet = new Set(
    Array.isArray(patch.$rm) ? patch.$rm.map((v) => String(v)) : [],
  );
  const updates = isPlainObject(patch.$u) ? patch.$u : null;

  const byKey = new Map();
  const nextArr = [];

  for (let i = 0; i < src.length; i += 1) {
    const item = src[i];
    const k = item && typeof item === 'object' ? String(item[keyField]) : null;
    if (k !== null && removedSet.has(k)) continue;
    let nextItem = item;
    if (k !== null && updates && Object.prototype.hasOwnProperty.call(updates, k)) {
      nextItem = applyStatePatch(item, updates[k]);
    }
    nextArr.push(nextItem);
    if (k !== null) byKey.set(k, nextItem);
  }

  if (Array.isArray(patch.$a)) {
    for (let i = 0; i < patch.$a.length; i += 1) {
      const addedItem = cloneValue(patch.$a[i]);
      nextArr.push(addedItem);
      if (addedItem && typeof addedItem === 'object') {
        byKey.set(String(addedItem[keyField]), addedItem);
      }
    }
  }

  if (Array.isArray(patch.$ord)) {
    const reordered = [];
    const used = new Set();
    for (let i = 0; i < patch.$ord.length; i += 1) {
      const k = String(patch.$ord[i]);
      if (byKey.has(k) && !used.has(k)) {
        reordered.push(byKey.get(k));
        used.add(k);
      }
    }
    for (let i = 0; i < nextArr.length; i += 1) {
      const item = nextArr[i];
      const k = item && typeof item === 'object' ? String(item[keyField]) : null;
      if (k === null || !used.has(k)) {
        reordered.push(item);
      }
    }
    return reordered;
  }

  return nextArr;
}

/**
 * Apply a patch computed by `computeStatePatch` with structural-sharing copy-on-write.
 * Never mutates `base` in place.
 */
export function applyStatePatch(base, patch) {
  if (patch === NO_CHANGE || patch === undefined) return base;

  if (patch === null || typeof patch !== 'object') {
    return patch;
  }

  if (Array.isArray(patch)) {
    return cloneValue(patch);
  }

  if (isPlainObject(patch)) {
    if (patch.$r !== undefined || Object.prototype.hasOwnProperty.call(patch, '$r')) {
      return cloneValue(patch.$r);
    }
    if (typeof patch.$sap === 'string') {
      return `${typeof base === 'string' ? base : ''}${patch.$sap}`;
    }
    if (Array.isArray(patch.$ap)) {
      const prefix = Array.isArray(base) ? base.slice() : [];
      return prefix.concat(patch.$ap.map(cloneValue));
    }
    if (typeof patch.$k === 'string') {
      return applyKeyedArrayPatch(base, patch);
    }

    const out = isPlainObject(base) ? { ...base } : {};
    for (const k of Object.keys(patch)) {
      const pv = patch[k];
      if (isPlainObject(pv) && pv.$d === 1 && Object.keys(pv).length === 1) {
        delete out[k];
      } else {
        out[k] = applyStatePatch(out[k], pv);
      }
    }
    return out;
  }

  return cloneValue(patch);
}

// ============================================================================
// GPU Process `etime` Clock Helpers (avoids 40+ etime string churn per 15s tick)
// ============================================================================

/**
 * Parse POSIX `ps -o etime=` strings (`MM:SS`, `HH:MM:SS`, `D-HH:MM:SS`) into seconds.
 * Returns null if unparseable.
 */
export function parseEtimeSeconds(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  let days = 0;
  let rest = s;
  const dashIdx = s.indexOf('-');
  if (dashIdx !== -1) {
    const d = Number(s.slice(0, dashIdx));
    if (!Number.isInteger(d) || d < 0) return null;
    days = d;
    rest = s.slice(dashIdx + 1);
  }
  const parts = rest.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, sec] = nums;
    if (sec >= 60) return null;
    return days * 86400 + m * 60 + sec;
  }
  const [h, m, sec] = nums;
  if (m >= 60 || sec >= 60) return null;
  return days * 86400 + h * 3600 + m * 60 + sec;
}

/**
 * Format elapsed seconds back into standard POSIX `ps -o etime=` format.
 */
export function formatEtimeSeconds(totalSec) {
  if (!Number.isFinite(totalSec) || totalSec < 0) return null;
  const s = Math.floor(totalSec);
  const days = Math.floor(s / 86400);
  const remDay = s % 86400;
  const hours = Math.floor(remDay / 3600);
  const mins = Math.floor((remDay % 3600) / 60);
  const secs = remDay % 60;
  const pad2 = (n) => String(n).padStart(2, '0');
  if (days > 0) {
    return `${days}-${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
  }
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}`;
  }
  return `${pad2(mins)}:${pad2(secs)}`;
}

export function advanceEtimeString(etimeStr, deltaSec) {
  if (!Number.isFinite(deltaSec) || deltaSec <= 0) return etimeStr;
  const cur = parseEtimeSeconds(etimeStr);
  if (cur === null) return etimeStr;
  return formatEtimeSeconds(cur + Math.round(deltaSec)) || etimeStr;
}

/**
 * Advance `etime` client-side for GPU processes on a patched host when `collectedAt`
 * advanced and the process itself did not carry an explicit `etime` update in the patch.
 */
export function advanceUnchangedTelemetryEtimes(prevTelemetry, nextTelemetry, telemetryPatch) {
  if (!isPlainObject(prevTelemetry) || !isPlainObject(nextTelemetry) || !isPlainObject(telemetryPatch)) {
    return nextTelemetry;
  }
  let result = nextTelemetry;
  for (const host of Object.keys(telemetryPatch)) {
    const hostPatch = telemetryPatch[host];
    const prevHost = prevTelemetry[host];
    const nextHost = result[host];
    if (!isPlainObject(hostPatch) || !isPlainObject(prevHost) || !isPlainObject(nextHost)) continue;
    if (!hostPatch.collectedAt || !prevHost.collectedAt || !Array.isArray(nextHost.gpus)) continue;

    const prevMs = Date.parse(prevHost.collectedAt);
    const nextMs = Date.parse(nextHost.collectedAt);
    const deltaSec = Math.round((nextMs - prevMs) / 1000);
    if (!Number.isFinite(deltaSec) || deltaSec <= 0 || deltaSec > 3600) continue;

    const gpusPatch = isPlainObject(hostPatch.gpus) && hostPatch.gpus.$k === 'index'
      ? hostPatch.gpus
      : null;

    let hostMutated = false;
    const nextGpus = nextHost.gpus.map((gpu) => {
      if (!gpu || !Array.isArray(gpu.processes) || gpu.processes.length === 0) return gpu;
      const gpuPatch = gpusPatch?.$u?.[String(gpu.index)];
      // If processes array was replaced wholesale, don't touch its etimes
      if (gpuPatch && Array.isArray(gpuPatch.processes)) return gpu;
      const procPatch = isPlainObject(gpuPatch?.processes) && gpuPatch.processes.$k === 'pid'
        ? gpuPatch.processes
        : null;
      const addedPids = new Set(
        Array.isArray(procPatch?.$a) ? procPatch.$a.map((p) => String(p?.pid)) : [],
      );

      let gpuMutated = false;
      const nextProcs = gpu.processes.map((proc) => {
        if (!proc || typeof proc.etime !== 'string') return proc;
        const pidKey = String(proc.pid);
        if (addedPids.has(pidKey)) return proc;
        if (procPatch?.$u?.[pidKey] && Object.prototype.hasOwnProperty.call(procPatch.$u[pidKey], 'etime')) {
          return proc;
        }
        const advanced = advanceEtimeString(proc.etime, deltaSec);
        if (advanced === proc.etime) return proc;
        gpuMutated = true;
        return { ...proc, etime: advanced };
      });
      if (!gpuMutated) return gpu;
      hostMutated = true;
      return { ...gpu, processes: nextProcs };
    });

    if (hostMutated) {
      if (result === nextTelemetry) result = { ...nextTelemetry };
      result[host] = { ...nextHost, gpus: nextGpus };
    }
  }
  return result;
}
