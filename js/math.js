export function calc3DAngle(a, b, c) {
  const v1 = { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
  const v2 = { x: c.x - b.x, y: c.y - b.y, z: c.z - b.z };
  const dot = v1.x * v2.x + v1.y * v2.y + v1.z * v2.z;
  const mag = Math.hypot(v1.x, v1.y, v1.z) * Math.hypot(v2.x, v2.y, v2.z);
  if (mag < 1e-6) return 0;
  return (Math.acos(Math.max(-1, Math.min(1, dot / mag))) * 180) / Math.PI;
}

export function dist3(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function calcStdDev(arr) {
  if (arr.length < 2) return 0;
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

export function meanStep(times) {
  if (times.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < times.length; i++) sum += times[i] - times[i - 1];
  return sum / (times.length - 1);
}

export function calc2DAngle(a, b, c, aspectRatio = 4 / 3) {
  const v1x = (a.x - b.x) * aspectRatio;
  const v1y = a.y - b.y;
  const v2x = (c.x - b.x) * aspectRatio;
  const v2y = c.y - b.y;
  const dot = v1x * v2x + v1y * v2y;
  const mag = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
  if (mag < 1e-6) return 180;
  return (Math.acos(Math.max(-1, Math.min(1, dot / mag))) * 180) / Math.PI;
}

export function percentile(arr, p) {
  if (!arr || arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

export function median(arr) {
  return percentile(arr, 0.5);
}

export function calcAlternatingStepSi(events) {
  const tLR = [];
  const tRL = [];
  const allSteps = [];

  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1];
    const curr = events[i];
    const dt = curr.tMs - prev.tMs;
    if (dt < 260 || dt > 1800) continue;
    if (prev.side === "L" && curr.side === "R") {
      tLR.push(dt);
      allSteps.push(dt);
    } else if (prev.side === "R" && curr.side === "L") {
      tRL.push(dt);
      allSteps.push(dt);
    }
  }

  const medStepMs = allSteps.length >= 2 ? median(allSteps) : 0;
  const cadenceSpm = medStepMs > 0 ? Math.round(60000 / medStepMs) : 0;

  if (tLR.length === 0 || tRL.length === 0) {
    return { si: 0, cadenceSpm };
  }
  const mLR = median(tLR);
  const mRL = median(tRL);
  const si = Math.min(45, (Math.abs(mLR - mRL) / (0.5 * (mLR + mRL))) * 100);
  return { si, cadenceSpm };
}